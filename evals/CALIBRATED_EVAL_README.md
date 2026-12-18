# OmniRAG Offline Calibrated Evaluation Gate (Option A)

This workflow integrates OmniRAG with the sibling [`calibrated-judge`](../../Calibrated%20LLM-as-Judge%20Evaluation%20Framework/README.md) (`cjudge`) framework to run statistically calibrated offline CI quality gates on grounded answers without modifying live chat/SSE/voice paths.

## Prerequisites & Environment Variables

`cjudge` does **not** auto-load `.env`. The Node wrapper [`evals/runCalibratedGate.js`](./runCalibratedGate.js) loads OmniRAG's root `.env` via `dotenv` and forwards `GEMINI_API_KEY` (and `GROQ_API_KEY` if set) into `cjudge` without printing secrets.

Set these in PowerShell (or `.env`) as needed:

```powershell
# Tenant user_id owning the evaluation corpus (largest YouTube + PDF corpus)
$env:EVAL_USER_ID = "6af776c65c88c70190ceb89c"

# Optional wrapper overrides
# $env:CJUDGE_REPO_PATH = "..\Calibrated LLM-as-Judge Evaluation Framework"
# $env:CJUDGE_BIN = "C:\path\to\cjudge.exe"
# $env:EVAL_BASELINE_PASS_RATE = "0.80"
# $env:EVAL_MIN_KAPPA = "0.60"
# $env:EVAL_MAX_REGRESSION = "0.05"
```

## Free-Tier Quota Care

- **Embeddings (`gemini-embedding-001`):** Every exported query calls OmniRAG hybrid retrieval (1 embedding call) + Cross-Encoder (`gemini-3.5-flash-lite`) + Generator (`gemini-3.5-flash-lite`). Use `--limit` and `--skip-existing` to batch safely across daily quotas.
- **Gemini judges:** `gemini-3.5-flash-lite` / `gemini-3.1-flash-lite` offer higher daily RPD headroom (~500 RPD reported; verify live) than `gemini-3.6-flash` (20 RPD cap observed Dec 2026). The wrapper defaults to `--backend gemini --model gemini-3.5-flash-lite --concurrency 1 --rpm 10`.
- **Groq judges:** Free tier caps observed around 100 RPD / 8K TPM / 200K TPD. `qwen/qwen3.8-27b` and `openai/gpt-oss-20b` work; `openai/gpt-oss-120b` returned HTTP 403.
- **SQLite Cache (`eval_cache.db`):** `cjudge run` caches verdicts per `(trace_id, rubric_hash, backend_id, model_name, prompt_version, pair_order)` so interrupted runs resume without re-spending quota.

## End-to-End PowerShell Workflow (Faithfulness)

### 1. Export OmniRAG Traces + Deterministic Checks
Runs `generateGroundedAnswer(question, { topK, userId })` across [`evals/calibrated_queries.json`](./calibrated_queries.json):
- Writes **all** deterministic results (contract schema, `expected_abstain`, `expected_citations`) to `evals/artifacts/omnirag_deterministic.json`.
- Flushes non-abstained traces (`is_abstained: false`) line-by-line to `evals/artifacts/omnirag_cal.jsonl` in `OmniRAGAdapter` format.

```powershell
# Optional dry-run check first
node evals/exportTraces.js --dry-run

# Full export (or add --limit 25 and resume later with --skip-existing)
npm run eval:export -- --user-id $env:EVAL_USER_ID
```

### 2. Blind Human Labeling (Calibration Ground Truth)
Label the exported non-abstained traces **before** inspecting judge verdicts to avoid confirmation bias. Labels are appended per trace to `evals/artifacts/omnirag_human_labels.jsonl` and support `[s]kip` / `[q]uit` resume:

```powershell
npm run eval:label
```

### 3. Score Traces with LLM Judge (`cjudge run`)
Defaults to `--adapter omnirag --rubric <sibling>/rubrics/omnirag_faithfulness.yaml --backend gemini --model gemini-3.5-flash-lite --concurrency 1 --rpm 10`:

```powershell
# Calibration run on Gemini 3.5 Flash-Lite
npm run eval:run

# Optional separate target run on a new trace file
npm run eval:run -- `
  --traces evals/artifacts/omnirag_target.jsonl `
  --output evals/artifacts/omnirag_verdicts_gemini_target.jsonl
```

### 4. Calibrate Prevalence & Judge Agreement (`cjudge calibrate`)
Computes Rogan-Gladen calibrated pass rate (with 95% bootstrap CI), TPR/TNR/Youden's J, Cohen's kappa, and Krippendorff's alpha:

```powershell
npm run eval:calibrate

# Or with a separate target verdict file:
npm run eval:calibrate -- `
  --cal-verdicts evals/artifacts/omnirag_verdicts_gemini.jsonl `
  --target-verdicts evals/artifacts/omnirag_verdicts_gemini_target.jsonl `
  --output evals/artifacts/omnirag_cal_report.json
```

### 5. Optional Multi-Judge Benchmark (Gemini vs Groq vs Ollama)
Ensure `GROQ_API_KEY` is set in `.env` or shell for Groq, and a local Ollama server is running for Ollama:

```powershell
npm run eval:run -- --backend groq --model qwen/qwen3.8-27b --rpm 6 --output evals/artifacts/omnirag_verdicts_groq_qwen27b.jsonl
npm run eval:run -- --backend groq --model openai/gpt-oss-20b --rpm 6 --output evals/artifacts/omnirag_verdicts_groq_gptoss20b.jsonl
npm run eval:run -- --backend ollama --model qwen2.5:3b --output evals/artifacts/omnirag_verdicts_ollama_qwen3b.jsonl

npm run eval:benchmark -- `
  --judge-run "gemini-3.5-flash-lite=evals/artifacts/omnirag_verdicts_gemini.jsonl" `
  --judge-run "groq-qwen3.8-27b=evals/artifacts/omnirag_verdicts_groq_qwen27b.jsonl" `
  --judge-run "groq-gpt-oss-20b=evals/artifacts/omnirag_verdicts_groq_gptoss20b.jsonl" `
  --judge-run "ollama-qwen2.5-3b=evals/artifacts/omnirag_verdicts_ollama_qwen3b.jsonl"
```

### 6. Enforce 3-Way CI Quality Gate (`cjudge gate`)
Propagates `cjudge`'s exact exit code:
- `0`: Healthy judge + calibrated pass rate meets baseline (`>= baseline - max_regression`)
- `1`: `APP_REGRESSION` (judge healthy, calibrated app quality dropped)
- `2`: `JUDGE_HEALTH_FAIL` (judge failed `min_kappa`, `min_youden_j`, missing calibration class, or unstable bootstrap)

```powershell
npm run eval:gate -- --baseline-pass-rate 0.80
echo "Gate exit code: $LASTEXITCODE"
```

## Evaluating Citation Accuracy (`omnirag_citations.yaml`)

Switch `--rubric` to `omnirag_citations.yaml` (resolved automatically from the sibling `rubrics/` directory) and keep separate label/verdict/report paths:

```powershell
npm run eval:label -- --rubric omnirag_citations.yaml --output evals/artifacts/omnirag_citations_labels.jsonl
npm run eval:run -- --rubric omnirag_citations.yaml --output evals/artifacts/omnirag_citations_verdicts_gemini.jsonl
npm run eval:calibrate -- `
  --rubric omnirag_citations.yaml `
  --human-labels evals/artifacts/omnirag_citations_labels.jsonl `
  --cal-verdicts evals/artifacts/omnirag_citations_verdicts_gemini.jsonl `
  --output evals/artifacts/omnirag_citations_cal_report.json
npm run eval:gate -- --report evals/artifacts/omnirag_citations_cal_report.json --baseline-pass-rate 0.80
```
