// File: evals/exportTraces.js
import { setDefaultResultOrder } from 'node:dns';
import { setDefaultAutoSelectFamily } from 'node:net';
setDefaultResultOrder('ipv4first');
setDefaultAutoSelectFamily(false);

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

dotenv.config({ quiet: true });

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

const DEFAULT_QUERIES_PATH = path.join(__dirname, 'calibrated_queries.json');
const DEFAULT_OUT_PATH = path.join(__dirname, 'artifacts', 'omnirag_cal.jsonl');
const DEFAULT_DET_OUT_PATH = path.join(__dirname, 'artifacts', 'omnirag_deterministic.json');

function printHelp() {
  console.log(`OmniRAG Offline Evaluation Trace Exporter

Usage:
  node evals/exportTraces.js [options]

Options:
  --queries <path>    Input query dataset JSON (default: evals/calibrated_queries.json)
  --user-id <id>      Tenant user_id to query (fallback: EVAL_USER_ID env var)
  --out <path>        Answered traces JSONL for cjudge (default: evals/artifacts/omnirag_cal.jsonl)
  --det-out <path>    Full deterministic results JSON (default: evals/artifacts/omnirag_deterministic.json)
  --limit <n>         Evaluate at most N pending queries
  --top-k <n>         Default retrieval topK per query (default: 5)
  --delay-ms <n>      Optional pause in ms between queries (default: 0)
  --skip-existing     Resume by skipping query IDs already present in --det-out or --out
  --dry-run           Validate config and query file without querying MongoDB or Gemini
  -h, --help          Show this help message
`);
}

function parsePositiveInt(raw, flagName) {
  const num = Number(raw);
  if (!Number.isInteger(num) || num <= 0) {
    throw new Error(`${flagName} must be a positive integer, got "${raw}".`);
  }
  return num;
}

function parseNonNegativeInt(raw, flagName) {
  const num = Number(raw);
  if (!Number.isInteger(num) || num < 0) {
    throw new Error(`${flagName} must be a non-negative integer, got "${raw}".`);
  }
  return num;
}

function parseArgs(argv) {
  const opts = {
    queries: DEFAULT_QUERIES_PATH,
    userId: process.env.EVAL_USER_ID || '',
    out: DEFAULT_OUT_PATH,
    detOut: DEFAULT_DET_OUT_PATH,
    limit: null,
    topK: 5,
    delayMs: 0,
    skipExisting: false,
    dryRun: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
      continue;
    }
    if (arg === '--skip-existing') {
      opts.skipExisting = true;
      continue;
    }
    if (arg === '--dry-run') {
      opts.dryRun = true;
      continue;
    }

    const eqIdx = arg.indexOf('=');
    const flag = eqIdx !== -1 ? arg.slice(0, eqIdx) : arg;
    const inlineVal = eqIdx !== -1 ? arg.slice(eqIdx + 1) : null;

    const takeValue = () => {
      if (inlineVal !== null) return inlineVal;
      if (i + 1 >= argv.length) {
        throw new Error(`Missing value for flag ${flag}`);
      }
      i += 1;
      return argv[i];
    };

    switch (flag) {
      case '--queries':
        opts.queries = path.resolve(process.cwd(), takeValue());
        break;
      case '--user-id':
        opts.userId = takeValue().trim();
        break;
      case '--out':
        opts.out = path.resolve(process.cwd(), takeValue());
        break;
      case '--det-out':
        opts.detOut = path.resolve(process.cwd(), takeValue());
        break;
      case '--limit':
        opts.limit = parsePositiveInt(takeValue(), '--limit');
        break;
      case '--top-k':
        opts.topK = parsePositiveInt(takeValue(), '--top-k');
        break;
      case '--delay-ms':
        opts.delayMs = parseNonNegativeInt(takeValue(), '--delay-ms');
        break;
      default:
        throw new Error(`Unknown option: ${arg}. Run with --help for usage.`);
    }
  }

  return opts;
}

async function fileExists(targetPath) {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function loadQueries(queriesPath) {
  const raw = await fs.readFile(queriesPath, 'utf-8');
  const parsed = JSON.parse(raw);
  if (!Array.isArray(parsed)) {
    throw new Error(`Queries file "${queriesPath}" must contain a JSON array.`);
  }

  const seenIds = new Set();
  return parsed.map((item, idx) => {
    if (!item || typeof item !== 'object') {
      throw new Error(`Query entry at index ${idx} must be an object.`);
    }
    const traceId = String(item.query_id || item.trace_id || item.id || '').trim();
    const question = String(item.question || item.query || '').trim();
    if (!traceId) {
      throw new Error(`Query entry at index ${idx} is missing query_id / trace_id / id.`);
    }
    if (!question) {
      throw new Error(`Query "${traceId}" is missing question text.`);
    }
    if (seenIds.has(traceId)) {
      throw new Error(`Duplicate query ID "${traceId}" in "${queriesPath}".`);
    }
    seenIds.add(traceId);
    return { ...item, _traceId: traceId, _question: question };
  });
}

async function loadExistingState(outPath, detOutPath) {
  const existingIds = new Set();
  const detResults = [];

  if (await fileExists(detOutPath)) {
    const rawDet = await fs.readFile(detOutPath, 'utf-8');
    if (rawDet.trim()) {
      const parsed = JSON.parse(rawDet);
      const rows = Array.isArray(parsed) ? parsed : parsed?.results;
      if (Array.isArray(rows)) {
        for (const row of rows) {
          const id = String(row?.trace_id || row?.query_id || '').trim();
          if (id) {
            existingIds.add(id);
          }
          detResults.push(row);
        }
      }
    }
  }

  if (await fileExists(outPath)) {
    const rawOut = await fs.readFile(outPath, 'utf-8');
    for (const line of rawOut.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const parsed = JSON.parse(trimmed);
      const id = String(parsed?.trace_id || '').trim();
      if (id) {
        existingIds.add(id);
      }
    }
  }

  return { existingIds, detResults };
}

function buildDeterministicSummary({ userId, queriesPath, outPath, results }) {
  const totalEvaluated = results.length;
  const deterministicPassed = results.filter((r) => r.deterministic_passed).length;
  const deterministicFailed = totalEvaluated - deterministicPassed;
  const abstainedCount = results.filter((r) => r.is_abstained === true).length;
  const answeredCount = results.filter((r) => r.is_abstained === false).length;

  return {
    generated_at: new Date().toISOString(),
    user_id: userId,
    queries_path: path.relative(REPO_ROOT, queriesPath).replace(/\\/g, '/'),
    calibrated_traces_path: path.relative(REPO_ROOT, outPath).replace(/\\/g, '/'),
    total_evaluated: totalEvaluated,
    deterministic_passed: deterministicPassed,
    deterministic_failed: deterministicFailed,
    abstained_count: abstainedCount,
    answered_count: answeredCount,
    results,
  };
}

async function writeDeterministicReport(detOutPath, summaryPayload) {
  await fs.mkdir(path.dirname(detOutPath), { recursive: true });
  await fs.writeFile(detOutPath, JSON.stringify(summaryPayload, null, 2) + '\n', 'utf-8');
}

function isQuotaOrFatalApiError(err) {
  const status = err?.status ?? err?.code;
  const msg = String(err?.message || '').toLowerCase();
  return (
    status === 429 ||
    status === 401 ||
    status === 403 ||
    msg.includes('429') ||
    msg.includes('resource_exhausted') ||
    msg.includes('quota') ||
    msg.includes('api key') ||
    msg.includes('unauthorized')
  );
}

function runDeterministicChecks(queryItem, output, validateLLMOutput) {
  const failures = [];

  try {
    validateLLMOutput(output);
  } catch (err) {
    failures.push(`Contract violation: ${err.message}`);
  }

  if (
    typeof queryItem.expected_abstain === 'boolean' &&
    output?.is_abstained !== queryItem.expected_abstain
  ) {
    failures.push(
      `Abstention mismatch: expected is_abstained=${queryItem.expected_abstain}, got ${output?.is_abstained}`
    );
  }

  if (Array.isArray(queryItem.expected_citations) && queryItem.expected_citations.length > 0) {
    if (output?.is_abstained) {
      if (queryItem.expected_abstain !== true) {
        failures.push(
          `Missing required citations (model abstained): ${queryItem.expected_citations.join(', ')}`
        );
      }
    } else {
      const actualIds = new Set(
        (output?.citations || [])
          .map((c) => (typeof c === 'string' ? c : c?.chunk_id))
          .filter(Boolean)
      );
      const missing = queryItem.expected_citations.filter((cid) => !actualIds.has(cid));
      if (missing.length > 0) {
        failures.push(`Missing expected citation(s): ${missing.join(', ')}`);
      }
    }
  }

  return {
    passed: failures.length === 0,
    failures,
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  const queries = await loadQueries(opts.queries);
  let pendingQueries = queries;
  let existingDetResults = [];

  if (opts.skipExisting) {
    const existing = await loadExistingState(opts.out, opts.detOut);
    existingDetResults = existing.detResults;
    pendingQueries = queries.filter((q) => !existing.existingIds.has(q._traceId));
  }

  if (opts.limit !== null) {
    pendingQueries = pendingQueries.slice(0, opts.limit);
  }

  if (opts.dryRun) {
    const expectedAbstainCount = pendingQueries.filter((q) => q.expected_abstain === true).length;
    const expectedAnswerCount = pendingQueries.length - expectedAbstainCount;
    console.log('[Dry Run] Configuration validated without API or DB calls:');
    console.log(`  Queries file   : ${opts.queries}`);
    console.log(`  Total in file  : ${queries.length}`);
    console.log(`  Pending to run : ${pendingQueries.length} (answerable/borderline: ${expectedAnswerCount}, expected_abstain: ${expectedAbstainCount})`);
    console.log(`  User ID        : ${opts.userId || '(unset — pass --user-id or set EVAL_USER_ID for live run)'}`);
    console.log(`  Traces JSONL   : ${opts.out}`);
    console.log(`  Det report     : ${opts.detOut}`);
    console.log(`  Skip existing  : ${opts.skipExisting}`);
    console.log(`  Top-K          : ${opts.topK}`);
    return;
  }

  if (!opts.userId) {
    console.error(
      '[Export Error] Missing tenant user ID. Pass --user-id <id> or set EVAL_USER_ID in .env / shell.'
    );
    process.exitCode = 1;
    return;
  }

  if (pendingQueries.length === 0) {
    console.log('[Export] No pending queries to evaluate (all queries already present).');
    return;
  }

  const [{ generateGroundedAnswer }, { validateLLMOutput }, { closeDB }] = await Promise.all([
    import('../src/generation/generator.js'),
    import('../src/contracts/schema.js'),
    import('../src/config/db.js'),
  ]);

  await fs.mkdir(path.dirname(opts.out), { recursive: true });
  await fs.mkdir(path.dirname(opts.detOut), { recursive: true });

  if (!opts.skipExisting) {
    await fs.writeFile(opts.out, '', 'utf-8');
  }

  const detResults = opts.skipExisting ? [...existingDetResults] : [];
  let exportedCount = 0;

  console.log(
    `[Export] Running ${pendingQueries.length} query/queries for user_id=${opts.userId} (topK=${opts.topK})...`
  );

  try {
    for (let idx = 0; idx < pendingQueries.length; idx++) {
      const q = pendingQueries[idx];
      const traceId = q._traceId;
      const question = q._question;
      const topK = Number.isInteger(q.top_k) && q.top_k > 0 ? q.top_k : opts.topK;

      console.log(`[${idx + 1}/${pendingQueries.length}] ${traceId}: ${question}`);

      let result;
      try {
        result = await generateGroundedAnswer(question, {
          topK,
          userId: opts.userId,
        });
      } catch (err) {
        if (isQuotaOrFatalApiError(err)) {
          console.error(
            `[Export Aborted] API/Quota error on ${traceId}: ${err.message}\n` +
              'Progress so far has been flushed. Resume later with --skip-existing.'
          );
          await writeDeterministicReport(
            opts.detOut,
            buildDeterministicSummary({
              userId: opts.userId,
              queriesPath: opts.queries,
              outPath: opts.out,
              results: detResults,
            })
          );
          process.exitCode = 1;
          return;
        }

        const detFailureEntry = {
          trace_id: traceId,
          category: q.category ?? null,
          expected_abstain: q.expected_abstain ?? null,
          expected_source_id: q.expected_source_id ?? q.expected_video_id ?? null,
          is_abstained: null,
          deterministic_passed: false,
          deterministic_failures: [`Generation/Contract error: ${err.message}`],
          citations: [],
          retrieved_chunk_ids: [],
          model: null,
          latency_ms: null,
        };
        detResults.push(detFailureEntry);
        await writeDeterministicReport(
          opts.detOut,
          buildDeterministicSummary({
            userId: opts.userId,
            queriesPath: opts.queries,
            outPath: opts.out,
            results: detResults,
          })
        );
        console.warn(`  -> [DET FAIL] ${err.message}`);
        continue;
      }

      const output = result.output || {};
      const retrievedChunks = result.retrievedChunks || [];
      const telemetry = result.telemetry || {};
      const detCheck = runDeterministicChecks(q, output, validateLLMOutput);
      const citations = (output.citations || [])
        .map((c) => (typeof c === 'string' ? c : c?.chunk_id))
        .filter(Boolean);

      const detEntry = {
        trace_id: traceId,
        question,
        category: q.category ?? null,
        expected_abstain: q.expected_abstain ?? null,
        expected_citations: q.expected_citations ?? [],
        expected_source_id: q.expected_source_id ?? q.expected_video_id ?? null,
        is_abstained: Boolean(output.is_abstained),
        abstained_by_gate: Boolean(telemetry.abstainedByGate),
        deterministic_passed: detCheck.passed,
        deterministic_failures: detCheck.failures,
        citations,
        retrieved_chunk_ids: retrievedChunks.map((c) => c.chunk_id),
        video_ids: [
          ...new Set(retrievedChunks.map((c) => c.video_metadata?.video_id).filter(Boolean)),
        ],
        source_types: [...new Set(retrievedChunks.map((c) => c.source_type).filter(Boolean))],
        model: telemetry.model ?? null,
        latency_ms: telemetry.totalLatencyMs ?? null,
        tokens: {
          prompt: telemetry.promptTokens ?? 0,
          completion: telemetry.candidateTokens ?? 0,
          total: telemetry.totalTokens ?? 0,
        },
      };
      detResults.push(detEntry);

      await writeDeterministicReport(
        opts.detOut,
        buildDeterministicSummary({
          userId: opts.userId,
          queriesPath: opts.queries,
          outPath: opts.out,
          results: detResults,
        })
      );

      if (output.is_abstained === false) {
        const rawContentDiffs = retrievedChunks
          .filter((c) => c.content && c.content !== (c.compacted_content || c.content))
          .map((c) => ({ chunk_id: c.chunk_id, content: c.content }));

        const traceRow = {
          trace_id: traceId,
          question,
          retrieved_chunks: retrievedChunks.map((c) => {
            const title =
              String(c.video_metadata?.title || '')
                .replace(/\s+/g, ' ')
                .trim() || 'Untitled Source';
            return `[${c.chunk_id} | ${title}] ${c.compacted_content || c.content}`;
          }),
          final_answer: output.answer,
          citations,
          metadata: {
            category: q.category ?? null,
            expected_abstain: q.expected_abstain ?? null,
            expected_source_id: q.expected_source_id ?? q.expected_video_id ?? null,
            is_abstained: false,
            deterministic_passed: detCheck.passed,
            deterministic_failures: detCheck.failures,
            video_ids: detEntry.video_ids,
            source_types: detEntry.source_types,
            model: detEntry.model,
            latency_ms: detEntry.latency_ms,
            tokens: detEntry.tokens,
            ...(rawContentDiffs.length > 0 ? { raw_content_chunks: rawContentDiffs } : {}),
          },
        };

        await fs.appendFile(opts.out, JSON.stringify(traceRow) + '\n', 'utf-8');
        exportedCount += 1;
      }

      const statusTag = detCheck.passed ? 'DET PASS' : 'DET FAIL';
      const modeTag = output.is_abstained ? 'ABSTAINED' : `ANSWERED (${citations.length} cites)`;
      console.log(`  -> [${statusTag}] ${modeTag} | ${detEntry.latency_ms ?? 0}ms`);

      if (opts.delayMs > 0 && idx < pendingQueries.length - 1) {
        await new Promise((r) => setTimeout(r, opts.delayMs));
      }
    }

    const summary = buildDeterministicSummary({
      userId: opts.userId,
      queriesPath: opts.queries,
      outPath: opts.out,
      results: detResults,
    });
    await writeDeterministicReport(opts.detOut, summary);

    console.log(
      `\n[Export Complete] Evaluated: ${summary.total_evaluated} | ` +
        `Det Passed: ${summary.deterministic_passed}/${summary.total_evaluated} | ` +
        `Answered JSONL flushed: ${exportedCount} (total answered: ${summary.answered_count}) | ` +
        `Abstained: ${summary.abstained_count}`
    );
    console.log(`  Traces JSONL : ${opts.out}`);
    console.log(`  Det report   : ${opts.detOut}`);
  } finally {
    await closeDB();
  }
}

main().catch((err) => {
  console.error('[Export Error]:', err.message);
  process.exitCode = 1;
});
