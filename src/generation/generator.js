// File: src/generation/generator.js
import { GoogleGenAI } from '@google/genai';
import dotenv from 'dotenv';
import { retrieveAndCompact } from '../retrieval/compactor.js';
import { RAG_RESPONSE_SCHEMA, validateLLMOutput } from '../contracts/schema.js';
import { closeDB } from '../config/db.js';
import { runWithModelFallback } from '../services/geminiRetry.js';

dotenv.config({ quiet: true });

// Use v1beta so strict JSON schema streaming (responseSchema) is enabled
const ai = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  apiVersion: 'v1beta',
  httpOptions: { apiVersion: 'v1beta' },
});

const GENERATION_MODELS = [
  ...new Set([
    process.env.GENERATION_MODEL || 'gemini-3.5-flash-lite',
    'gemini-3.5-flash-lite',
    'gemini-3.1-flash-lite',
    'gemini-2.5-flash',
  ]),
];

// Gemini 2.5 Flash reference pricing per 1M tokens (for observability cost tracking)
const COST_PER_1M_INPUT_USD = 0.15;
const COST_PER_1M_OUTPUT_USD = 0.60;

const SYSTEM_INSTRUCTION = `You are a zero-hallucination FAANG technical research assistant.
You must answer the user's question using ONLY the provided <chunk> blocks.

STRICT GROUNDING & CITATION RULES:
1. Every factual claim in your "answer" MUST include an inline citation tag formatted strictly as <chunk id="CHUNK_ID"> (e.g., <chunk id="vid_72x_14:32">). Never use a self-closing slash like <chunk id="CHUNK_ID"/>.
2. Every chunk you cite in "answer" MUST also be included in the "citations" array with its exact chunk_id, video_id, and timestamp taken from the <chunk> attributes.
3. Do NOT extrapolate, guess, or use outside knowledge.
4. CRITICAL RULE: You MUST include the exact citation tag <chunk id="vid_..."> (without "/>") at the end of any sentence that uses information from the context. If a chunk is in your citations array, its exact tag MUST appear in your answer text.
5. ABSTENTION PATH: If the provided <chunk> blocks are empty or do not explicitly contain the factual answer to the user's question, you MUST set "is_abstained": true, "answer": null, and "citations": [].`;

/**
 * Calculates estimated inference cost in USD from token counts.
 */
function calculateCostUsd(promptTokens, candidateTokens) {
  const inputCost = (promptTokens / 1_000_000) * COST_PER_1M_INPUT_USD;
  const outputCost = (candidateTokens / 1_000_000) * COST_PER_1M_OUTPUT_USD;
  return Number((inputCost + outputCost).toFixed(8));
}

/**
 * Detects validateLLMOutput errors where a cited chunk_id lacks its inline <chunk id="..."> tag.
 */
function isCitationMismatchError(err) {
  return typeof err?.message === 'string' && err.message.startsWith('Citation Mismatch:');
}

const SELF_CLOSING_CHUNK_TAG_REGEX =
  /<chunk\s+id="(vid_[a-zA-Z0-9_-]+_\d{1,2}:\d{2}(?::\d{2})?)"\s*\/>/g;

/**
 * Canonicalizes already-emitted self-closing tags (<chunk id="..."/>) to <chunk id="...">
 * so strict schema validation and frontend rendering match without inserting new tags.
 */
function canonicalizeSelfClosingChunkTags(output) {
  if (output && typeof output.answer === 'string') {
    output.answer = output.answer.replace(
      SELF_CLOSING_CHUNK_TAG_REGEX,
      '<chunk id="$1">'
    );
  }
  return output;
}

/**
 * Formats surviving compacted chunks for downstream observability and eval trace export.
 */
function formatRetrievedChunks(survivingChunks = []) {
  return survivingChunks.map((chunk) => {
    const videoId = chunk.video_metadata?.video_id ?? null;
    return {
      chunk_id: chunk.chunk_id,
      compacted_content: chunk.compacted_content ?? chunk.content ?? '',
      content: chunk.content ?? '',
      cross_encoder_score: chunk.cross_encoder_score ?? null,
      rrf_score: chunk.rrf_score ?? null,
      vector_rank: chunk.vector_rank ?? null,
      bm25_rank: chunk.bm25_rank ?? null,
      vector_score: chunk.vectorScore ?? null,
      bm25_score: chunk.bm25Score ?? null,
      source_type: String(videoId || '').startsWith('pdf_') ? 'pdf' : 'youtube',
      video_metadata: chunk.video_metadata ?? null,
      time_bounds: chunk.time_bounds ?? null,
      token_metrics: chunk.token_metrics ?? null,
    };
  });
}

/**
 * End-to-End Grounded RAG Generator with Streaming, 503 Model Fallback & TTFT Telemetry
 *
 * @param {string} query - The user's technical question
 * @param {object} options
 * @param {number} [options.topK=5] - Number of RRF candidates to retrieve
 * @param {string|null} [options.userId=null] - Authenticated user ID for corpus isolation
 * @param {function} [options.onStreamDelta] - Optional callback invoked on each streamed JSON chunk (used for SSE)
 * @param {function} [options.onStreamReset] - Optional callback invoked when a partial stream resets before model fallback
 */
export async function generateGroundedAnswer(
  query,
  { topK = 5, userId = null, onStreamDelta = null, onStreamReset = null } = {}
) {
  const pipelineStartMs = performance.now();

  // 1. Hybrid Retrieval + Cross-Encoder Filtering + Context Compaction (User-Scoped)
  const retrievalResult = await retrieveAndCompact(query, topK, userId);
  const retrievalLatencyMs = Math.round(performance.now() - pipelineStartMs);

  // 2. Deterministic Abstention Short-Circuit:
  // If 0 chunks survived the Cross-Encoder threshold (0.5), immediately abstain
  // with zero generation hallucination risk and zero LLM output token cost.
  if (retrievalResult.survivingChunks.length === 0) {
    const abstainedPayload = {
      is_abstained: true,
      answer: null,
      citations: [],
    };

    validateLLMOutput(abstainedPayload);

    const serialized = JSON.stringify(abstainedPayload);
    if (onStreamDelta) {
      onStreamDelta(serialized);
    }

    return {
      query,
      output: abstainedPayload,
      retrievedChunks: [],
      telemetry: {
        model: GENERATION_MODELS[0],
        abstainedByGate: true,
        retrievalLatencyMs,
        ttftMs: 0,
        generationLatencyMs: 0,
        totalLatencyMs: retrievalLatencyMs,
        promptTokens: 0,
        candidateTokens: 0,
        totalTokens: 0,
        estimatedCostUsd: 0,
        compactionMetrics: retrievalResult.telemetry,
      },
    };
  }

  // 3. Stream Grounded JSON Response from Gemini (3.5 -> 3.1 -> 2.5 with 503 Fallback & Retry)
  // Retry at most once on Citation Mismatch ONLY when no deltas were streamed (!onStreamDelta)
  // or when the caller explicitly supports resetting a streamed buffer (onStreamReset, e.g. SSE).
  const MAX_CITATION_RETRIES = 1;
  const canRetryCitationMismatch = !onStreamDelta || typeof onStreamReset === 'function';

  let activeModel = GENERATION_MODELS[0];
  let firstTtftMs = null;
  let totalGenerationLatencyMs = 0;
  let totalPromptTokens = 0;
  let totalCandidateTokens = 0;
  let totalTokens = 0;
  let citationRetries = 0;
  let parsedOutput = null;
  let lastJsonText = '';
  let lastValidationError = '';

  const basePrompt = `User Question: "${query}"

Context Chunks:
${retrievalResult.formattedContext}

Generate the strictly grounded JSON response following the required schema.`;

  for (let attempt = 0; attempt <= MAX_CITATION_RETRIES; attempt++) {
    const prompt =
      attempt === 0
        ? basePrompt
        : `${basePrompt}

Previous Response (failed contract validation):
${lastJsonText}

Validation Error:
${lastValidationError}

Fix the response so EVERY chunk_id listed in "citations" has its exact inline tag <chunk id="CHUNK_ID"> (with NO self-closing slash — replace any <chunk id="CHUNK_ID"/> with <chunk id="CHUNK_ID">) placed at the end of the corresponding sentence(s) in "answer" (or remove a chunk_id from "citations" only if no claim in "answer" uses it). Return strictly valid JSON following the required schema.`;

    let genStartMs = performance.now();
    let attemptTtftMs = null;
    let accumulatedJsonText = '';
    let usageMetadata = null;
    let attemptEmittedDelta = false;

    await runWithModelFallback({
      label: attempt === 0 ? 'Generator' : 'Generator (Citation Retry)',
      models: GENERATION_MODELS,
      attemptFn: async (modelName) => {
        activeModel = modelName;
        genStartMs = performance.now();
        attemptTtftMs = null;
        accumulatedJsonText = '';
        usageMetadata = null;
        attemptEmittedDelta = false;

        try {
          const responseStream = await ai.models.generateContentStream({
            model: modelName,
            contents: [{ role: 'user', parts: [{ text: prompt }] }],
            config: {
              systemInstruction: SYSTEM_INSTRUCTION,
              temperature: 0.0,
              responseMimeType: 'application/json',
              responseSchema: RAG_RESPONSE_SCHEMA,
            },
          });

          for await (const chunk of responseStream) {
            if (attemptTtftMs === null) {
              attemptTtftMs = Math.round(performance.now() - genStartMs);
            }

            const deltaText = chunk.text || '';
            if (deltaText) {
              accumulatedJsonText += deltaText;
              attemptEmittedDelta = true;
              if (onStreamDelta) {
                onStreamDelta(deltaText);
              }
            }

            if (chunk.usageMetadata) {
              usageMetadata = chunk.usageMetadata;
            }
          }
        } catch (err) {
          if (attemptEmittedDelta && onStreamReset) {
            onStreamReset();
          }
          accumulatedJsonText = '';
          throw err;
        }
      },
    });

    const attemptGenLatencyMs = Math.round(performance.now() - genStartMs);
    totalGenerationLatencyMs += attemptGenLatencyMs;
    if (firstTtftMs === null) {
      firstTtftMs = attemptTtftMs ?? attemptGenLatencyMs;
    }

    const attemptPromptTokens = usageMetadata?.promptTokenCount || 0;
    const attemptCandidateTokens = usageMetadata?.candidatesTokenCount || 0;
    const attemptTotalTokens =
      usageMetadata?.totalTokenCount || attemptPromptTokens + attemptCandidateTokens;

    totalPromptTokens += attemptPromptTokens;
    totalCandidateTokens += attemptCandidateTokens;
    totalTokens += attemptTotalTokens;

    // 4. Parse, Canonicalize Self-Closing Citation Tags & Enforce Runtime Contract (schema.js)
    try {
      parsedOutput = canonicalizeSelfClosingChunkTags(JSON.parse(accumulatedJsonText));
      validateLLMOutput(parsedOutput);
      break;
    } catch (err) {
      if (
        attempt < MAX_CITATION_RETRIES &&
        isCitationMismatchError(err) &&
        canRetryCitationMismatch
      ) {
        citationRetries += 1;
        lastJsonText = accumulatedJsonText;
        lastValidationError = err.message;
        console.warn(
          `[Generator] ${err.message} — retrying once (1/${MAX_CITATION_RETRIES}) to fix inline citation tags...`
        );
        if (attemptEmittedDelta && onStreamReset) {
          onStreamReset();
        }
        continue;
      }
      throw err;
    }
  }

  const totalLatencyMs = Math.round(performance.now() - pipelineStartMs);

  return {
    query,
    output: parsedOutput,
    retrievedChunks: formatRetrievedChunks(retrievalResult.survivingChunks),
    telemetry: {
      model: activeModel,
      abstainedByGate: false,
      retrievalLatencyMs,
      ttftMs: firstTtftMs ?? totalGenerationLatencyMs,
      generationLatencyMs: totalGenerationLatencyMs,
      totalLatencyMs,
      promptTokens: totalPromptTokens,
      candidateTokens: totalCandidateTokens,
      totalTokens,
      estimatedCostUsd: calculateCostUsd(totalPromptTokens, totalCandidateTokens),
      citationRetries,
      compactionMetrics: retrievalResult.telemetry,
    },
  };
}

// CLI Test Runner: Tests both Grounded Generation (eval_001) and Abstention Path (eval_002)
if (process.argv[1] && process.argv[1].endsWith('generator.js')) {
  (async () => {
    const testQueries = [
      'How does adding jitter prevent the thundering herd problem during service retries?',
      'What database engine did the speaker recommend for storing biometric fingerprint data?',
    ];

    for (const q of testQueries) {
      console.log(`\n============================================================`);
      console.log(`[Generator Test] Query: "${q}"`);

      const result = await generateGroundedAnswer(q, {
        topK: 5,
        onStreamDelta: (delta) => process.stdout.write(delta),
      });

      console.log('\n\n[Contract Validation]: PASSED (validateLLMOutput)');
      console.log('[Parsed Output]:', JSON.stringify(result.output, null, 2));
      console.log('[Telemetry]:', JSON.stringify(result.telemetry, null, 2));
    }
  })()
    .catch((err) => {
      console.error('\n[Generator Error]:', err.message);
      process.exitCode = 1;
    })
    .finally(() => closeDB());
}