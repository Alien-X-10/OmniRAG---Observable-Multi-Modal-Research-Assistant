// File: evals/runCalibratedGate.js
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

dotenv.config({ path: path.join(REPO_ROOT, '.env'), quiet: true });

const DEFAULT_SIBLING_NAME = 'Calibrated LLM-as-Judge Evaluation Framework';
const VALID_SUBCOMMANDS = new Set(['label', 'run', 'calibrate', 'benchmark', 'gate']);

const ARTIFACTS_DIR = path.join(__dirname, 'artifacts');
const DEFAULT_TRACES = path.join(ARTIFACTS_DIR, 'omnirag_cal.jsonl');
const DEFAULT_HUMAN_LABELS = path.join(ARTIFACTS_DIR, 'omnirag_human_labels.jsonl');
const DEFAULT_CAL_REPORT = path.join(ARTIFACTS_DIR, 'omnirag_cal_report.json');
const DEFAULT_BENCHMARK_JSON = path.join(ARTIFACTS_DIR, 'omnirag_benchmark.json');
const DEFAULT_BENCHMARK_MD = path.join(ARTIFACTS_DIR, 'omnirag_benchmark.md');

function printHelp(resolvedSibling, resolvedCmd) {
  console.log(`OmniRAG Calibrated LLM-as-Judge Wrapper

Usage:
  node evals/runCalibratedGate.js <subcommand> [cjudge flags...] [--dry-run]

Subcommands:
  label       Interactive blind human labeling (cjudge label)
  run         Score exported OmniRAG traces with SQLite cache (cjudge run)
  calibrate   Compute Rogan-Gladen prevalence + kappa/alpha stats (cjudge calibrate)
  benchmark   Compare multiple judges against human labels (cjudge benchmark)
  gate        Enforce 3-way CI gate (0=PASS, 1=APP_REGRESSION, 2=JUDGE_HEALTH_FAIL)

OmniRAG Defaults:
  --adapter             omnirag
  --rubric              <sibling>/rubrics/omnirag_faithfulness.yaml
  --backend             gemini
  --model               gemini-3.5-flash-lite (when backend is gemini/gemini-flash)
  --concurrency         1
  --rpm                 10 (for cloud backends)
  --min-kappa           0.60 (or EVAL_MIN_KAPPA)
  --max-regression      0.05 (or EVAL_MAX_REGRESSION)
  --baseline-pass-rate  0.80 (or EVAL_BASELINE_PASS_RATE)

Environment Overrides:
  CJUDGE_REPO_PATH         Override sibling framework repo path
  CJUDGE_BIN               Override cjudge executable or Python path
  EVAL_BASELINE_PASS_RATE  Default baseline pass rate for gate (default: 0.80)
  EVAL_MIN_KAPPA           Default min Cohen's kappa for gate (default: 0.60)
  EVAL_MAX_REGRESSION      Default max regression drop for gate (default: 0.05)

Resolved Paths:
  Sibling repo : ${resolvedSibling}
  cjudge CLI   : ${resolvedCmd.display}
`);
}

function resolveSiblingRepo() {
  if (process.env.CJUDGE_REPO_PATH && process.env.CJUDGE_REPO_PATH.trim()) {
    return path.resolve(process.env.CJUDGE_REPO_PATH.trim());
  }
  return path.resolve(REPO_ROOT, '..', DEFAULT_SIBLING_NAME);
}

function findCommandOnPath(cmdName) {
  const finder = process.platform === 'win32' ? 'where.exe' : 'which';
  const res = spawnSync(finder, [cmdName], { encoding: 'utf-8', shell: false });
  if (res.status === 0 && res.stdout) {
    const first = res.stdout
      .split(/\r?\n/)
      .map((s) => s.trim())
      .find(Boolean);
    if (first) return first;
  }
  return null;
}

function isPythonExecutable(binPath) {
  const base = path.basename(binPath).toLowerCase();
  return base === 'python' || base === 'python.exe' || base === 'python3' || base === 'py' || base === 'py.exe';
}

function resolveCjudgeCommand(siblingRepo) {
  const pythonModuleShim = [
    '-c',
    'import sys; from calibrated_judge.cli import app; sys.exit(app())',
  ];

  const envBin = process.env.CJUDGE_BIN?.trim();
  if (envBin) {
    if (isPythonExecutable(envBin)) {
      return {
        command: envBin,
        prefixArgs: pythonModuleShim,
        display: `${envBin} -c "from calibrated_judge.cli import app; ..."`,
      };
    }
    return {
      command: envBin,
      prefixArgs: [],
      display: envBin,
    };
  }

  const isWin = process.platform === 'win32';
  const venvDirs = ['.venv', 'venv'];
  const cjudgeCandidates = [];
  const pythonCandidates = [];

  for (const dir of venvDirs) {
    if (isWin) {
      cjudgeCandidates.push(path.join(siblingRepo, dir, 'Scripts', 'cjudge.exe'));
      pythonCandidates.push(path.join(siblingRepo, dir, 'Scripts', 'python.exe'));
    } else {
      cjudgeCandidates.push(path.join(siblingRepo, dir, 'bin', 'cjudge'));
      pythonCandidates.push(path.join(siblingRepo, dir, 'bin', 'python'));
    }
  }

  for (const candidate of cjudgeCandidates) {
    if (fs.existsSync(candidate)) {
      return { command: candidate, prefixArgs: [], display: candidate };
    }
  }

  for (const candidate of pythonCandidates) {
    if (fs.existsSync(candidate)) {
      return {
        command: candidate,
        prefixArgs: pythonModuleShim,
        display: `${candidate} (calibrated_judge.cli:app)`,
      };
    }
  }

  const onPath = findCommandOnPath(isWin ? 'cjudge.exe' : 'cjudge') || findCommandOnPath('cjudge');
  if (onPath) {
    return { command: onPath, prefixArgs: [], display: onPath };
  }

  const pythonFallbacks = isWin ? ['python.exe', 'py.exe'] : ['python3', 'python'];
  for (const py of pythonFallbacks) {
    const resolvedPy = findCommandOnPath(py);
    if (resolvedPy) {
      return {
        command: resolvedPy,
        prefixArgs: py.startsWith('py') ? ['-3', ...pythonModuleShim] : pythonModuleShim,
        display: `${resolvedPy} (calibrated_judge.cli:app)`,
      };
    }
  }

  throw new Error(
    `Could not locate cjudge executable or Python environment. Checked CJUDGE_BIN, ` +
      `"${siblingRepo}\\.venv", PATH, and system Python. Set CJUDGE_BIN explicitly.`
  );
}

function hasFlag(args, flagName) {
  return args.some((arg) => arg === flagName || arg.startsWith(`${flagName}=`));
}

function getFlagValue(args, flagName) {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === flagName && i + 1 < args.length) {
      return args[i + 1];
    }
    if (args[i].startsWith(`${flagName}=`)) {
      return args[i].slice(flagName.length + 1);
    }
  }
  return null;
}

function normalizeRubricArg(args, siblingRepo) {
  const result = [...args];
  for (let i = 0; i < result.length; i++) {
    let val = null;
    let mode = null;
    if (result[i] === '--rubric' && i + 1 < result.length) {
      val = result[i + 1];
      mode = 'split';
    } else if (result[i].startsWith('--rubric=')) {
      val = result[i].slice('--rubric='.length);
      mode = 'eq';
    }

    if (val && !fs.existsSync(path.resolve(process.cwd(), val))) {
      const candidates = [
        path.join(siblingRepo, val),
        path.join(siblingRepo, 'rubrics', val),
        path.join(siblingRepo, 'rubrics', val.endsWith('.yaml') ? val : `${val}.yaml`),
      ];
      const matched = candidates.find((p) => fs.existsSync(p));
      if (matched) {
        if (mode === 'split') {
          result[i + 1] = matched;
        } else {
          result[i] = `--rubric=${matched}`;
        }
      }
    }
  }
  return result;
}

function buildSubcommandArgs(subcommand, rawUserArgs, siblingRepo) {
  const userArgs = normalizeRubricArg(rawUserArgs, siblingRepo);

  if (userArgs.includes('--help') || userArgs.includes('-h')) {
    return [subcommand, ...userArgs];
  }

  const defaultRubric = path.join(siblingRepo, 'rubrics', 'omnirag_faithfulness.yaml');
  const finalArgs = [subcommand];

  switch (subcommand) {
    case 'label': {
      if (!hasFlag(userArgs, '--traces')) finalArgs.push('--traces', DEFAULT_TRACES);
      if (!hasFlag(userArgs, '--rubric')) finalArgs.push('--rubric', defaultRubric);
      if (!hasFlag(userArgs, '--adapter')) finalArgs.push('--adapter', 'omnirag');
      if (!hasFlag(userArgs, '--output')) finalArgs.push('--output', DEFAULT_HUMAN_LABELS);
      break;
    }
    case 'run': {
      const effectiveBackend = (getFlagValue(userArgs, '--backend') || 'gemini').toLowerCase();
      const isGemini = effectiveBackend === 'gemini' || effectiveBackend === 'gemini-flash';
      const isLocal = effectiveBackend === 'ollama' || effectiveBackend === 'llama-server';

      if (!hasFlag(userArgs, '--traces')) finalArgs.push('--traces', DEFAULT_TRACES);
      if (!hasFlag(userArgs, '--rubric')) finalArgs.push('--rubric', defaultRubric);
      if (!hasFlag(userArgs, '--adapter')) finalArgs.push('--adapter', 'omnirag');
      if (!hasFlag(userArgs, '--backend')) finalArgs.push('--backend', 'gemini');
      if (isGemini && !hasFlag(userArgs, '--model')) {
        finalArgs.push('--model', 'gemini-3.5-flash-lite');
      }
      if (!hasFlag(userArgs, '--concurrency')) finalArgs.push('--concurrency', '1');
      if (!isLocal && !hasFlag(userArgs, '--rpm')) finalArgs.push('--rpm', '10');
      if (!hasFlag(userArgs, '--output')) {
        finalArgs.push(
          '--output',
          path.join(ARTIFACTS_DIR, `omnirag_verdicts_${effectiveBackend}.jsonl`)
        );
      }
      break;
    }
    case 'calibrate': {
      if (!hasFlag(userArgs, '--human-labels')) {
        finalArgs.push('--human-labels', DEFAULT_HUMAN_LABELS);
      }
      if (!hasFlag(userArgs, '--cal-verdicts')) {
        finalArgs.push(
          '--cal-verdicts',
          path.join(ARTIFACTS_DIR, 'omnirag_verdicts_gemini.jsonl')
        );
      }
      if (!hasFlag(userArgs, '--rubric')) finalArgs.push('--rubric', defaultRubric);
      if (!hasFlag(userArgs, '--output')) finalArgs.push('--output', DEFAULT_CAL_REPORT);
      break;
    }
    case 'benchmark': {
      if (!hasFlag(userArgs, '--human-labels')) {
        finalArgs.push('--human-labels', DEFAULT_HUMAN_LABELS);
      }
      if (!hasFlag(userArgs, '--rubric')) finalArgs.push('--rubric', defaultRubric);
      if (!hasFlag(userArgs, '--output-json')) {
        finalArgs.push('--output-json', DEFAULT_BENCHMARK_JSON);
      }
      if (!hasFlag(userArgs, '--output-md')) {
        finalArgs.push('--output-md', DEFAULT_BENCHMARK_MD);
      }
      break;
    }
    case 'gate': {
      const baseline = process.env.EVAL_BASELINE_PASS_RATE || '0.80';
      const minKappa = process.env.EVAL_MIN_KAPPA || '0.60';
      const maxRegression = process.env.EVAL_MAX_REGRESSION || '0.05';

      if (!hasFlag(userArgs, '--report')) finalArgs.push('--report', DEFAULT_CAL_REPORT);
      if (!hasFlag(userArgs, '--baseline-pass-rate')) {
        finalArgs.push('--baseline-pass-rate', baseline);
      }
      if (!hasFlag(userArgs, '--min-kappa')) finalArgs.push('--min-kappa', minKappa);
      if (!hasFlag(userArgs, '--max-regression')) {
        finalArgs.push('--max-regression', maxRegression);
      }
      break;
    }
    default:
      break;
  }

  finalArgs.push(...userArgs);
  return finalArgs;
}

function buildChildEnv(siblingRepo) {
  const childEnv = { ...process.env };
  if (process.env.GEMINI_API_KEY) {
    childEnv.GEMINI_API_KEY = process.env.GEMINI_API_KEY;
  }
  if (process.env.GROQ_API_KEY) {
    childEnv.GROQ_API_KEY = process.env.GROQ_API_KEY;
  }

  const siblingSrc = path.join(siblingRepo, 'src');
  if (fs.existsSync(siblingSrc)) {
    const existingPyPath = childEnv.PYTHONPATH ? `${path.delimiter}${childEnv.PYTHONPATH}` : '';
    childEnv.PYTHONPATH = `${siblingSrc}${existingPyPath}`;
  }
  return childEnv;
}

function main() {
  const rawArgs = process.argv.slice(2);
  const siblingRepo = resolveSiblingRepo();
  const cjudge = resolveCjudgeCommand(siblingRepo);

  if (rawArgs.length === 0 || rawArgs[0] === '--help' || rawArgs[0] === '-h') {
    printHelp(siblingRepo, cjudge);
    process.exitCode = 0;
    return;
  }

  const subcommand = rawArgs[0];
  if (!VALID_SUBCOMMANDS.has(subcommand)) {
    console.error(
      `[Calibrated Gate Error] Unknown subcommand "${subcommand}". Expected one of: ${Array.from(
        VALID_SUBCOMMANDS
      ).join(', ')}.`
    );
    process.exitCode = 2;
    return;
  }

  if (!fs.existsSync(siblingRepo)) {
    console.error(
      `[Calibrated Gate Error] Sibling framework repo not found at "${siblingRepo}". ` +
        `Set CJUDGE_REPO_PATH to override.`
    );
    process.exitCode = 2;
    return;
  }

  const restArgs = rawArgs.slice(1);
  const isDryRun = restArgs.includes('--dry-run');
  const cleanRestArgs = restArgs.filter((a) => a !== '--dry-run');

  const cjudgeArgs = buildSubcommandArgs(subcommand, cleanRestArgs, siblingRepo);
  const fullSpawnArgs = [...cjudge.prefixArgs, ...cjudgeArgs];
  const childEnv = buildChildEnv(siblingRepo);

  if (isDryRun) {
    console.log('[Dry Run] Resolved calibrated-judge invocation:');
    console.log(`  Sibling repo   : ${siblingRepo}`);
    console.log(`  Command        : ${cjudge.command}`);
    console.log(`  Args           : ${JSON.stringify(fullSpawnArgs)}`);
    console.log(`  GEMINI_API_KEY : ${childEnv.GEMINI_API_KEY ? 'set' : 'unset'}`);
    console.log(`  GROQ_API_KEY   : ${childEnv.GROQ_API_KEY ? 'set' : 'unset'}`);
    process.exitCode = 0;
    return;
  }

  const result = spawnSync(cjudge.command, fullSpawnArgs, {
    cwd: REPO_ROOT,
    env: childEnv,
    stdio: 'inherit',
    shell: false,
  });

  if (result.error) {
    console.error(`[Calibrated Gate Error] Failed to execute cjudge: ${result.error.message}`);
    process.exitCode = 1;
    return;
  }

  process.exitCode = typeof result.status === 'number' ? result.status : 1;
}

main();
