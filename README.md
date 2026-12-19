# OmniRAG — Observable Multi-Modal Research Assistant

A production-deployed, hallucination-resistant **Agentic RAG (Retrieval-Augmented Generation)** platform featuring multi-modal ingestion (YouTube + PDF Vision), non-blocking SSE background indexing, real-time Gemini Live voice interaction, strict per-user tenant isolation, live latency/cost observability, and a calibrated LLM-as-a-Judge evaluation suite.

- **Live Deployment:** https://omnirag-observable-multi-modal-research.onrender.com
- **Health Endpoint:** https://omnirag-observable-multi-modal-research.onrender.com/health
- **CI/CD Workflow:** GitHub Actions — `OmniRAG LLM-as-a-Judge Quality Gate` (`.github/workflows/eval-gate.yml`)

> **Note:** Hosted on Render's Free tier, so the first request after ~15 minutes of inactivity typically takes 30–50 seconds to wake the container.

---

## Core Engineering Highlights

- **Multi-Modal Ingestion Pipeline (YouTube + PDF Vision):**
  - **YouTube Technical Lectures:** 3-tier extraction pipeline (**Direct InnerTube API** -> **`yt-dlp` multi-client fallback** -> **duration-calibrated Gemini 2.5 Flash**) segmented into 80-second overlapping windows (18s overlap) with preserved timestamps.
  - **PDF Research Papers & Slide Decks:** Page-by-page extraction of dense text, equations, tables, and visual diagrams via **Gemini 2.5 Flash**, grouped into **<= 22,000-token rate-safe batches** to stay within TPM limits on large documents.
  - **Non-Blocking Background Jobs (`src/services/ingestJobs.js`):** Streams live batch progress and quota-cooldown timers over SSE to an interactive modal and floating bottom-right progress pill, with chunked MongoDB Atlas writes.
- **Strict Multi-Tenant Data Isolation & Guest Mode:**
  - Authenticated via **Bcrypt + JWT** with compound unique index `(user_id, chunk_id)` scoping every chunk, Atlas Search query, corpus item, and telemetry log to the active user.
  - Includes isolated **Guest Mode** (`guest_<id>`) with automatic TTL cleanup so reviewers can test the live app without registering.
- **Hybrid Retrieval + Reciprocal Rank Fusion (RRF):**
  - Runs **Dense Cosine Vector Search** (`3072`-D `gemini-embedding-001`) and **Lexical BM25 Search** concurrently in MongoDB Atlas, fusing candidate rankings via RRF ($k = 60$).
- **Title-Aware Cross-Encoder Gate & Spoken-Filler Compaction:**
  - A batched **Cross-Encoder LLM judge** scores candidate chunks with escaped source titles (`title="..."`) on `[0.0, 1.0]` and drops chunks below `0.50` to filter out-of-scope matches and reduce cross-video mix-ups.
  - A deterministic regex compactor strips conversational filler (`"um"`, `"you know"`, `"basically"`) before generation to cut prompt tokens and **Time-To-First-Token (TTFT)**.
- **Deterministic `$0.00` Abstention & Canonicalized Citations:**
  - **0 Surviving Chunks:** Short-circuits immediately with `is_abstained: true`, `answer: null`, and `$0.00` generation cost.
  - **>= 1 Surviving Chunk:** Streams schema-enforced JSON over **Server-Sent Events (SSE)** with automatic Gemini `503` model fallback (`geminiRetry.js`), self-closing `<chunk id="..."/>` tag canonicalization, and at most 1 SSE-safe citation-mismatch repair retry (`generator.js`). Citations render as clickable YouTube deep-links (`&t=...s`) and PDF page badges.
- **Real-Time Voice Live Sidecar (`voice-service/`):**
  - Python FastAPI WebSocket sidecar running **`gemini-3.8-live`** with browser AudioWorklets for mic capture / PCM playback, barge-in interruption state tracking (`voice_state.py`), and a `/ws/voice` WebSocket proxy bundled inside the single Render Docker image via `start.sh`.
- **Observability & Calibrated Evaluation Suite (`evals/`):**
  - Live **Midnight Emerald** telemetry sidebar tracking **Avg TTFT**, **Total Tokens**, **Cumulative USD Cost**, **Tokens Saved**, and **Active APIs**.
  - Legacy CI gate (`evals/runEvals.js`) plus offline **`calibrated-judge` (`cjudge`)** integration (`evals/runCalibratedGate.js`) for Rogan–Gladen pass-rate calibration, inter-rater agreement, and 3-way gating (`0 = PASS`, `1 = APP_REGRESSION`, `2 = JUDGE_HEALTH_FAIL`).

---

## System Architecture

```text
+------------------------------------------------------------------------------+
|                  LANE A: MULTI-MODAL INGESTION & STORE                       |
|                                                                              |
|  [YouTube URL] --> InnerTube / yt-dlp / Gemini 2.5 Flash (80s Windows) --+   |
|  [PDF / Deck]  --> Gemini 2.5 Flash Vision (<=22k TPM Token Batches)  ---+   |
|                    (Async SSE Job Runner + Floating Progress Pill)       |   |
|                                                                          v   |
|             gemini-embedding-001 (3072-D) + JWT / Guest user_id              |
|                                      |                                       |
|                                      v                                       |
|         MongoDB Atlas (`video_chunks` | Index: user_id + chunk_id)           |
+--------------------------------------+---------------------------------------+
                                       |
                                       v  Query (Chat SSE or Voice Live /ws/voice)
+------------------------------------------------------------------------------+
|                 LANE B: HYBRID RETRIEVAL & RELEVANCE GATE                    |
|                                                                              |
|   +-------------------------------+    +-------------------------------+     |
|   | Atlas $vectorSearch (3072-D)  |    | Atlas $search (Lexical BM25)  |     |
|   |  (Pre-filtered by user_id)    |    |  (Pre-filtered by user_id)    |     |
|   +---------------+---------------+    +---------------+---------------+     |
|                   +------------------+-----------------+                     |
|                                      v                                       |
|                   Reciprocal Rank Fusion (RRF, k = 60)                       |
|                                      |                                       |
|                                      v                                       |
|        Title-Aware Cross-Encoder Gate (>= 0.50) + Token Compactor            |
+--------------------------------------+---------------------------------------+
                                       |
                        +--------------+--------------+
                        v (0 Chunks)                  v (>= 1 Chunk)
+-------------------------------+  +-------------------------------------------+
| DETERMINISTIC ABSTENTION      |  | GROUNDED SSE JSON / VOICE LIVE            |
|  - is_abstained: true         |  |  - Strict schema + tag canonicalization   |
|  - $0.00 Generation Cost      |  |  - 1/1 SSE-safe citation repair retry     |
+-------------------------------+  |  - 503 fallback chain + <chunk id="...">  |
                                   +--------------------+----------------------+
                                                        |
                                                        v
                                   +-------------------------------------------+
                                   | TELEMETRY, CI/CD & CALIBRATED EVALS       |
                                   |  - Live TTFT / Token / USD Dashboard      |
                                   |  - GitHub Actions 2-case Gate (runEvals)  |
                                   |  - Offline cjudge n_cal=86 Suite          |
                                   +-------------------------------------------+
```

---

## Calibrated LLM-as-a-Judge Benchmark (`n_cal = 86`)

To verify whether an automated judge can reliably grade OmniRAG faithfulness without masking failures behind raw pass rates, `56` exported production traces (**`54 PASS / 2 FAIL`** adjudicated: `cal_043` cross-video mix-up and `cal_061` surname leak) were pooled with **`30`** synthetic stress traces (**`14 PASS / 16 FAIL`**, generated via local `ollama qwen2.5:3b`) strictly for **judge-health calibration** (`68 PASS / 18 FAIL` total; rubric SHA-256 `ca84fa850ad74312d98d2bf1137171a679dc8acc5e2e7b999089148985438e6c`). Actual target pass rates were evaluated solely on the **`56` production traces** (`--baseline-pass-rate 0.80`, `--min-kappa 0.60`, `--max-regression 0.05`).

| Judge | Role / Status | Prod-only κ (TNR) | Stress-only κ (TNR) | Pooled κ (95% CI) | Pooled α | Pooled TPR / TNR / J | Quote Grounded | Gate Exit |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **`gemini-3.1-flash-lite`** | **CI/CD / Fast Gate** | `-0.024` (`0/2`) | `0.598` (`13/16`) | **`0.677`** (`[0.460, 0.859]`) | `0.679` | `0.941 / 0.722 / 0.663` | `71/86` (`82.6%`) | **`0` (PASS)** |
| **`groq / qwen/qwen3.8-27b`** | **Pre-Release Audit** | **`0.548` (`2/2`)** | `0.384` (`14/16`) | **`0.638`** (`[0.440, 0.806]`) | `0.636` | `0.853 / 0.889 / 0.742` | **`82/86` (`95.3%`)** | **`0` (PASS)** |
| `kaggle qwen2.5:14b (v2)` | Retired (`< 0.60`) | `-0.034` (`0/1`, `n=53`) | `0.342` (`9/16`) | `0.362` (`n=83`*) | — | `0.848 / 0.529 / 0.378` | `45/83` (`54.2%`) | Fail |
| `kaggle qwen2.5:14b (v1)` | Retired (`< 0.60`) | `0.000` (`0/2`) | `0.051` (`2/16`) | `0.139` (`n=86`) | — | `0.985 / 0.111 / 0.096` | `80/86` (`93.0%`) | Fail |
| `ollama qwen2.5:3b (CPU)` | Retired (`< 0.60`) | `-0.031` (`0/1`**) | Not run | Not run | — | — | `32/56` (`57.1%`) | Fail (`2`) |

*\*`v2` encountered 3 output-truncation failures (`cal_007`, `cal_061`, `cal_062`). \*\*Scored against the original `55 PASS / 1 FAIL` split prior to adjudicating `cal_061`.*

### Engineering Takeaways & Known Limits

- **Why dual judges matter:** `gemini-3.1-flash-lite` is fast and avoids Groq's free-tier `100 RPD` cap, clearing the pooled gate (`exit_code = 0`, zero warnings), yet **distribution shift** helps it — on the `56` production traces alone, it missed both subtle failures (`cal_043`, `cal_061`). `groq / qwen/qwen3.8-27b` caught `16/18` total failures (including `2/2` real production bugs) with `95.3%` quote grounding; its `7` stress-pool disagreements (`005`, `006`, `007`, `012`, `015`, `026`, `028`) were stricter-than-human catches on subtle extrapolations/cross-chunk conflicts.
- **Shared blind spot:** Both cloud judges missed flattened PDF exam-routine table shifts (`stress_cal_002`, `stress_cal_004`), making structured table extraction the top future v2 upgrade.
- **Pre-fix calibration basis & CI bounds:** The `n_cal = 86` metrics above reflect traces exported **before** commit `884c899` (title-aware context/Cross-Encoder, self-closing `<chunk id="..."/>` canonicalization, and 1/1 citation repair retry); targeted rechecks confirmed `cal_002`, `cal_011`, `cal_035`, and `cal_055` recovered to `DET PASS`, and `cal_043` abstained without mixing videos. On `n_cal = 86`, Rogan–Gladen clipped both calibrated pass rates to `100.0%` (adjudicated production: `54/56 = 96.4%`), and both lower 95% CI bounds for `κ` remain below `0.60` (`0.460` and `0.440`).
- **CI vs. offline suite:** `.github/workflows/eval-gate.yml` currently enforces the 2-case golden dataset gate (`evals/runEvals.js`, passing on run `#9`); the full `cjudge` benchmark runs offline via `evals/runCalibratedGate.js` (raw JSONL/JSON artifacts are gitignored under `evals/artifacts/`).

---

## Tech Stack

| Layer | Technologies |
| :--- | :--- |
| **Frontend** | React 19, Vite, Tailwind CSS (Midnight Emerald UI), SSE, Web AudioWorklets |
| **Backend** | Node.js 22 (ESM), Express, Multer, Bcrypt, JWT, `http-proxy-middleware` |
| **Voice Sidecar** | Python 3, FastAPI, Uvicorn, WebSockets (`gemini-3.8-live`) |
| **Database & Search** | MongoDB Atlas (`$vectorSearch` 3072-D Cosine + `$search` BM25 + TTL indexes) |
| **AI & Evals** | `@google/genai` (`gemini-2.5-flash`, `gemini-3.1-flash-lite`, `gemini-3.5-flash-lite`, `gemini-embedding-001`), Groq (`qwen/qwen3.8-27b`), `calibrated-judge` (`cjudge`) |
| **Media & DevOps** | `yt-dlp`, `ffmpeg`, multi-stage Docker (`start.sh`), GitHub Actions CI/CD, Render |

---

## Project Structure

```text
OmniRAG - Observable Multi-Modal Research Assistant/
├── .github/
│   └── workflows/
│       └── eval-gate.yml              # GitHub Actions CI/CD gate (evals/runEvals.js)
├── evals/
│   ├── CALIBRATED_EVAL_README.md      # PowerShell runbook for cjudge workflow
│   ├── calibrated_queries.json        # 75-query corpus benchmark (65 grounded + 10 abstain)
│   ├── exportTraces.js                # Trace exporter + deterministic citation checks
│   ├── generateStressPool.js          # Zero-API local Ollama stress-trace generator
│   ├── golden_dataset.json            # CI/CD golden factual & abstention cases
│   ├── runCalibratedGate.js           # Node wrapper around sibling `cjudge` CLI
│   └── runEvals.js                    # Automated 2-case LLM-as-a-Judge CI runner
├── omnirag-frontend/                  # React + Vite + Tailwind Midnight Emerald UI
│   ├── public/worklets/
│   │   ├── mic-capture-processor.js   # AudioWorklet for live microphone PCM capture
│   │   └── pcm-player-processor.js    # AudioWorklet for streaming PCM audio playback
│   └── src/
│       ├── components/
│       │   ├── ChatWindow.jsx         # SSE answer stream & clickable citation pills
│       │   ├── CommandInput.jsx       # Prompt bar
│       │   ├── Login.jsx              # JWT Sign-In, Register & Guest Mode screen
│       │   ├── Modals.jsx             # Ingestion modal, live SSE progress & pill
│       │   ├── TelemetrySidebar.jsx   # Live TTFT, tokens, cost & API status panel
│       │   ├── TopNavbar.jsx          # Navigation tabs, user badge & logout
│       │   ├── VoicePanel.tsx         # Gemini Live voice session UI
│       │   └── WorkspaceViews.jsx     # History, Corpus manager & About diagram
│       └── hooks/
│           ├── useIngestJob.js        # Background ingestion SSE state hook
│           └── useVoiceSession.ts     # WebSocket + AudioWorklet voice hook
├── src/
│   ├── config/db.js                   # Singleton MongoDB pool & compound/TTL indexes
│   ├── contracts/schema.js            # Runtime contracts & Gemini output schema
│   ├── generation/generator.js        # SSE generator, tag canonicalizer & retry
│   ├── ingestion/
│   │   ├── pdfIngest.js               # Gemini 2.5 Flash PDF extractor & batcher
│   │   └── ytIngest.js                # 3-tier YouTube extractor & chunker
│   ├── middleware/telemetry.js        # Per-request latency, token & cost logger
│   ├── retrieval/
│   │   ├── compactor.js               # Title-aware Cross-Encoder & filler compactor
│   │   └── hybridSearch.js            # User-scoped Vector + BM25 search & RRF
│   ├── services/
│   │   ├── auth.js                    # Bcrypt hashing, JWT & Guest Mode auth
│   │   ├── embedder.js                # Asymmetric embedding service
│   │   ├── geminiRetry.js             # 503 fallback & transient retry helper
│   │   └── ingestJobs.js              # Async background job runner + SSE stream
│   └── server.js                      # Express API, SSE endpoints & /ws/voice proxy
├── voice-service/
│   ├── rag_tool_adapter.py            # RAG search tool bridge for Voice Live
│   ├── requirements.txt               # Python sidecar dependencies
│   ├── tests/
│   │   └── test_voice_barge_in_race.py # Automated barge-in cancellation test
│   ├── voice_orchestrator.py          # FastAPI WebSocket orchestrator (:8010)
│   └── voice_state.py                 # Interruption & turn-state tracker
├── .dockerignore
├── Dockerfile                         # Multi-stage Node 22 + Python venv + yt-dlp/ffmpeg
├── package.json
└── start.sh                           # Launches Voice sidecar + Express container
```

---

## Local Setup & Quickstart

### 1. Prerequisites
- **Node.js** `v22+` (or `v20+`)
- **Python 3.10+** *(optional, for the Voice Live sidecar or `cjudge` CLI)*
- **MongoDB Atlas** cluster (M0 Free Tier or higher)
- **Google Gemini API Key** (`GEMINI_API_KEY`)
- *(Optional)* `yt-dlp` and `ffmpeg` for local YouTube fallback, and `GROQ_API_KEY` for Groq audit runs

### 2. Configure Environment Variables
Create a `.env` file in the root directory:

```env
MONGODB_URI="mongodb+srv://<username>:<password>@<cluster-url>/?retryWrites=true&w=majority"
DB_NAME="omnirag"
COLLECTION_NAME="video_chunks"
GEMINI_API_KEY="your_google_gemini_api_key"
JWT_SECRET="your_strong_random_jwt_secret"
PORT=3000
```

### 3. Install Dependencies
```bash
npm install
npm --prefix omnirag-frontend install
```

### 4. Run Locally
```bash
# Terminal 1: Backend API server (http://localhost:3000)
node src/server.js

# Terminal 2: Vite frontend dev server (http://localhost:5173)
npm --prefix omnirag-frontend run dev

# Terminal 3 (optional): Python Voice Live sidecar (http://127.0.0.1:8010)
uvicorn voice_orchestrator:app --app-dir voice-service --host 127.0.0.1 --port 8010
```

Open **`http://localhost:5173`**, register (or click **Continue as Guest**), click **`+ Ingest`** to index a PDF or YouTube lecture, and query in **Chat** or **Voice Live**.

---

## CLI Utilities & Evaluation Commands

```bash
# Seed mock lecture & verify MongoDB indexes
node src/ingestion/ytIngest.js --mock

# Ingest a YouTube lecture or PDF from CLI
node src/ingestion/ytIngest.js "https://www.youtube.com/watch?v=7xTGNNLPyMI"
node src/ingestion/pdfIngest.js ./path/to/slides.pdf

# Run the CI/CD golden dataset gate (2 cases)
node evals/runEvals.js

# Run the offline calibrated-judge workflow (see evals/CALIBRATED_EVAL_README.md)
npm run eval:export -- --user-id "<your_user_id>"
npm run eval:label
npm run eval:run -- --model gemini-3.1-flash-lite
npm run eval:calibrate
npm run eval:gate -- --baseline-pass-rate 0.80
```

---

## CI/CD & Docker Deployment

1. **GitHub Actions Secrets:** Under **Settings -> Secrets and variables -> Actions -> Repository secrets**, configure:
   - `MONGODB_URI`
   - `GEMINI_API_KEY`
2. Pushes and pull requests to `main` automatically run `.github/workflows/eval-gate.yml` (`node evals/runEvals.js`).
3. **Production Docker Build & Run** (bundles frontend, Express, `yt-dlp`, `ffmpeg`, and Python Voice Live sidecar):
   ```bash
   docker build -t omnirag .
   docker run -p 3000:3000 --env-file .env omnirag
   ```