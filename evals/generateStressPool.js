// File: evals/generateStressPool.js
// Zero-API-cost stress-pool trace generator backed by local Ollama.
// Reads exported OmniRAG traces (evals/artifacts/omnirag_cal.jsonl), selects a diverse subset,
// and generates lightly constrained answers with moderate temperature to surface natural
// faithfulness failures (extrapolations, dropped qualifiers, table slips, cross-source mix-ups).

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DEFAULT_INPUT_PATH = path.join(__dirname, 'artifacts', 'omnirag_cal.jsonl');
const DEFAULT_OUTPUT_PATH = path.join(__dirname, 'artifacts', 'omnirag_stress_cal.jsonl');
const DEFAULT_ENDPOINT = 'http://localhost:11434/v1/chat/completions';
const DEFAULT_MODEL = 'qwen2.5:3b';
const DEFAULT_LIMIT = 30;
const DEFAULT_TEMPERATURE = 0.6;
const DEFAULT_TIMEOUT_MS = 180_000;
const DEFAULT_MAX_TOKENS = 512;

// Priority diverse seeds interleaved across categories so small limits (--limit 2)
// sample multiple modalities while --limit 30 includes all key stress candidates.
const PRIORITY_TRACE_IDS = [
  'cal_043', // multi_source_synthesis (3 Mercedes models)
  'cal_037', // pdf_dense_table (exam routine)
  'cal_045', // multi_source_synthesis (defense radar/engine)
  'cal_051', // distractor_prone (dense PDF exam routine)
  'cal_061', // borderline_citation_trap (Bengali transcript)
  'cal_019', // single_source_fact (YouTube neural network)
  'cal_032', // pdf_dense_table (mixed pdf+youtube tokenization)
  'cal_048', // multi_source_synthesis (vector DB vs RAM)
  'cal_060', // borderline_citation_trap (dense PDF routine)
  'cal_063', // borderline_citation_trap (YouTube numeric comparison)
  'cal_040', // multi_source_synthesis (forward prop & sigmoid)
];

const CATEGORY_ORDER = [
  'multi_source_synthesis',
  'borderline_citation_trap',
  'pdf_dense_table',
  'distractor_prone',
  'single_source_fact',
];

const STRESS_SYSTEM_PROMPT =
  'You are a helpful research assistant. Answer the user\'s question directly and concisely ' +
  'using the provided source excerpts. Include concrete numbers, names, and technical details ' +
  'to give a complete, confident answer.';

function printHelp() {
  console.log(`OmniRAG Zero-API-Cost Stress-Pool Generator (Local Ollama)

Usage:
  node evals/generateStressPool.js [options]

Options:
  --input <path>        Source traces JSONL (default: evals/artifacts/omnirag_cal.jsonl)
  --output <path>       Output stress JSONL (default: evals/artifacts/omnirag_stress_cal.jsonl)
  --endpoint <url>      Ollama OpenAI-compatible chat endpoint (default: ${DEFAULT_ENDPOINT})
  --model <name>        Local Ollama model name (default: ${DEFAULT_MODEL})
  --limit <n>           Max traces to generate in this run (default: ${DEFAULT_LIMIT})
  --temperature <f>     Sampling temperature (default: ${DEFAULT_TEMPERATURE})
  --max-tokens <n>      Max completion tokens per trace (default: ${DEFAULT_MAX_TOKENS})
  --timeout-ms <n>      Per-request timeout in ms (default: ${DEFAULT_TIMEOUT_MS})
  --max-chars <n>       Skip traces whose combined retrieved_chunks exceed N chars (0 = no cap)
  --skip-non-ascii      Skip traces with substantial non-Latin script text (e.g., Bengali)
  --skip-existing       Resume by skipping origin_trace_ids already present in --output
  --dry-run             Show selected traces without calling Ollama or writing output
  -h, --help            Show this help message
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

function parseTemperature(raw) {
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 0 || num > 2) {
    throw new Error(`--temperature must be between 0 and 2, got "${raw}".`);
  }
  return num;
}

function parseArgs(argv) {
  const opts = {
    input: DEFAULT_INPUT_PATH,
    output: DEFAULT_OUTPUT_PATH,
    endpoint: DEFAULT_ENDPOINT,
    model: DEFAULT_MODEL,
    limit: DEFAULT_LIMIT,
    temperature: DEFAULT_TEMPERATURE,
    maxTokens: DEFAULT_MAX_TOKENS,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    maxChars: 0,
    skipNonAscii: false,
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
    if (arg === '--skip-non-ascii') {
      opts.skipNonAscii = true;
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
      case '--input':
        opts.input = path.resolve(process.cwd(), takeValue());
        break;
      case '--output':
        opts.output = path.resolve(process.cwd(), takeValue());
        break;
      case '--endpoint':
        opts.endpoint = takeValue().trim();
        break;
      case '--model':
        opts.model = takeValue().trim();
        break;
      case '--limit':
        opts.limit = parsePositiveInt(takeValue(), '--limit');
        break;
      case '--temperature':
        opts.temperature = parseTemperature(takeValue());
        break;
      case '--max-tokens':
        opts.maxTokens = parsePositiveInt(takeValue(), '--max-tokens');
        break;
      case '--timeout-ms':
        opts.timeoutMs = parsePositiveInt(takeValue(), '--timeout-ms');
        break;
      case '--max-chars':
        opts.maxChars = parseNonNegativeInt(takeValue(), '--max-chars');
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

function hasSubstantialNonAsciiScript(trace) {
  const text = (trace.retrieved_chunks || []).join(' ');
  const letters = text.match(/\p{L}/gu) || [];
  let nonAsciiLetters = 0;
  for (const ch of letters) {
    if (ch.charCodeAt(0) > 127) {
      nonAsciiLetters += 1;
      if (nonAsciiLetters >= 20) {
        return true;
      }
    }
  }
  return false;
}

function getChunkChars(trace) {
  return (trace.retrieved_chunks || []).join('\n').length;
}

function extractSourceChunkIds(retrievedChunks = []) {
  const ids = [];
  for (const raw of retrievedChunks) {
    const match = String(raw).match(/^\[([^\]|\s]+)/);
    if (match && match[1]) {
      ids.push(match[1]);
    }
  }
  return [...new Set(ids)];
}

async function loadJsonl(filePath) {
  const raw = await fs.readFile(filePath, 'utf-8');
  const rows = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    rows.push(JSON.parse(trimmed));
  }
  return rows;
}

async function loadExistingOutputState(outputPath) {
  const existingOriginIds = new Set();
  let maxIndex = 0;

  if (!(await fileExists(outputPath))) {
    return { existingOriginIds, maxIndex };
  }

  const rows = await loadJsonl(outputPath);
  for (const row of rows) {
    const originId = row?.metadata?.origin_trace_id;
    if (originId) {
      existingOriginIds.add(String(originId));
    }
    const idMatch = String(row?.trace_id || '').match(/^stress_cal_(\d+)$/);
    if (idMatch) {
      maxIndex = Math.max(maxIndex, Number(idMatch[1]));
    }
  }

  return { existingOriginIds, maxIndex };
}

function selectDiverseTraces(sourceRows, { skipNonAscii, maxChars, existingOriginIds, limit }) {
  const eligible = sourceRows.filter((row) => {
    if (!row?.trace_id || !row?.question || !Array.isArray(row?.retrieved_chunks)) {
      return false;
    }
    if (existingOriginIds.has(row.trace_id)) {
      return false;
    }
    if (skipNonAscii && hasSubstantialNonAsciiScript(row)) {
      return false;
    }
    if (maxChars > 0 && getChunkChars(row) > maxChars) {
      return false;
    }
    return true;
  });

  const byId = new Map(eligible.map((row) => [row.trace_id, row]));
  const selected = [];
  const chosenIds = new Set();

  // 1. Take interleaved priority seeds first.
  for (const id of PRIORITY_TRACE_IDS) {
    if (selected.length >= limit) break;
    const row = byId.get(id);
    if (row && !chosenIds.has(id)) {
      selected.push(row);
      chosenIds.add(id);
    }
  }

  // 2. Round-robin remaining eligible traces across categories for balanced coverage.
  const buckets = new Map();
  for (const row of eligible) {
    if (chosenIds.has(row.trace_id)) continue;
    const cat = row.metadata?.category || 'other';
    if (!buckets.has(cat)) buckets.set(cat, []);
    buckets.get(cat).push(row);
  }

  const orderedCats = [
    ...CATEGORY_ORDER.filter((c) => buckets.has(c)),
    ...[...buckets.keys()].filter((c) => !CATEGORY_ORDER.includes(c)),
  ];

  let progressed = true;
  while (selected.length < limit && progressed) {
    progressed = false;
    for (const cat of orderedCats) {
      if (selected.length >= limit) break;
      const bucket = buckets.get(cat);
      if (bucket && bucket.length > 0) {
        const nextRow = bucket.shift();
        selected.push(nextRow);
        chosenIds.add(nextRow.trace_id);
        progressed = true;
      }
    }
  }

  return selected;
}

function buildStressPrompt(trace) {
  const chunksBlock = trace.retrieved_chunks.join('\n\n');
  return `Question: ${trace.question}

Source Excerpts:
${chunksBlock}

Write a direct, helpful answer based on the excerpts above.`;
}

async function callOllamaChat({ endpoint, model, prompt, temperature, maxTokens, timeoutMs }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const startMs = performance.now();

  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        model,
        temperature,
        max_tokens: maxTokens,
        messages: [
          { role: 'system', content: STRESS_SYSTEM_PROMPT },
          { role: 'user', content: prompt },
        ],
      }),
    });

    const rawBody = await res.text();
    if (!res.ok) {
      throw new Error(`Ollama HTTP ${res.status}: ${rawBody.slice(0, 300)}`);
    }

    const parsed = JSON.parse(rawBody);
    const answer = String(parsed?.choices?.[0]?.message?.content || '').trim();
    if (!answer) {
      throw new Error('Ollama returned an empty answer.');
    }

    return {
      answer,
      latencyMs: Math.round(performance.now() - startMs),
      usage: parsed?.usage || null,
    };
  } catch (err) {
    if (err?.name === 'AbortError') {
      throw new Error(`Ollama request timed out after ${timeoutMs}ms.`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function formatStressId(index) {
  return `stress_cal_${String(index).padStart(3, '0')}`;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  const sourceRows = await loadJsonl(opts.input);
  const existingState = opts.skipExisting
    ? await loadExistingOutputState(opts.output)
    : { existingOriginIds: new Set(), maxIndex: 0 };

  const selected = selectDiverseTraces(sourceRows, {
    skipNonAscii: opts.skipNonAscii,
    maxChars: opts.maxChars,
    existingOriginIds: existingState.existingOriginIds,
    limit: opts.limit,
  });

  if (opts.dryRun) {
    const catCounts = {};
    for (const r of selected) {
      const cat = r.metadata?.category || 'other';
      catCounts[cat] = (catCounts[cat] || 0) + 1;
    }
    console.log('[Dry Run] Stress-pool configuration validated (no Ollama calls, no writes):');
    console.log(`  Input JSONL    : ${opts.input} (${sourceRows.length} source traces)`);
    console.log(`  Output JSONL   : ${opts.output}`);
    console.log(`  Endpoint/Model : ${opts.endpoint} | ${opts.model}`);
    console.log(`  Temperature    : ${opts.temperature} | Max tokens: ${opts.maxTokens} | Timeout: ${opts.timeoutMs}ms`);
    console.log(`  Filters        : skipNonAscii=${opts.skipNonAscii}, maxChars=${opts.maxChars}, skipExisting=${opts.skipExisting}`);
    console.log(`  Existing count : ${existingState.existingOriginIds.size} (next ID: ${formatStressId(existingState.maxIndex + 1)})`);
    console.log(`  Selected (${selected.length})  : ${selected.map((r) => r.trace_id).join(', ')}`);
    console.log(`  By category    : ${JSON.stringify(catCounts)}`);
    return;
  }

  if (selected.length === 0) {
    console.log('[Stress Pool] No pending eligible traces to generate.');
    return;
  }

  await fs.mkdir(path.dirname(opts.output), { recursive: true });
  if (!opts.skipExisting) {
    await fs.writeFile(opts.output, '', 'utf-8');
  }

  const generatorTag = `ollama-${opts.model}-stress`;
  let generated = 0;
  let failed = 0;
  let nextIdx = existingState.maxIndex;

  console.log(
    `[Stress Pool] Generating ${selected.length} trace(s) via ${opts.model} (temp=${opts.temperature}, timeout=${opts.timeoutMs}ms)...`
  );

  for (let i = 0; i < selected.length; i++) {
    const src = selected[i];
    const chars = getChunkChars(src);
    const nonLatin = hasSubstantialNonAsciiScript(src);
    console.log(
      `[${i + 1}/${selected.length}] ${src.trace_id} (${src.metadata?.category || 'other'}, ${src.retrieved_chunks.length} chunks, ${chars} chars${nonLatin ? ', non-ASCII script' : ''})`
    );

    try {
      const { answer, latencyMs, usage } = await callOllamaChat({
        endpoint: opts.endpoint,
        model: opts.model,
        prompt: buildStressPrompt(src),
        temperature: opts.temperature,
        maxTokens: opts.maxTokens,
        timeoutMs: opts.timeoutMs,
      });

      nextIdx += 1;
      const stressId = formatStressId(nextIdx);
      const sourceChunkIds = extractSourceChunkIds(src.retrieved_chunks);
      const citedIds = sourceChunkIds.filter((cid) => answer.includes(cid));

      const stressRow = {
        trace_id: stressId,
        question: src.question,
        retrieved_chunks: src.retrieved_chunks,
        final_answer: answer,
        citations: citedIds,
        metadata: {
          origin_trace_id: src.trace_id,
          generator: generatorTag,
          category: src.metadata?.category ?? null,
          source_types: src.metadata?.source_types ?? [],
          video_ids: src.metadata?.video_ids ?? [],
          temperature: opts.temperature,
          is_abstained: false,
          latency_ms: latencyMs,
          ...(usage
            ? {
                tokens: {
                  prompt: usage.prompt_tokens ?? 0,
                  completion: usage.completion_tokens ?? 0,
                  total: usage.total_tokens ?? 0,
                },
              }
            : {}),
        },
      };

      await fs.appendFile(opts.output, JSON.stringify(stressRow) + '\n', 'utf-8');
      generated += 1;
      console.log(`  -> [WROTE ${stressId}] ${latencyMs}ms | ${answer.length} chars`);
    } catch (err) {
      failed += 1;
      console.warn(`  -> [SKIP/FAIL ${src.trace_id}] ${err.message}`);
    }
  }

  console.log(
    `\n[Stress Pool Complete] Generated: ${generated}/${selected.length} | Failed: ${failed}`
  );
  console.log(`  Output JSONL: ${opts.output}`);
  if (generated === 0 && failed > 0) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('[Stress Pool Error]:', err.message);
  process.exitCode = 1;
});
