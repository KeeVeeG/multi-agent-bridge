#!/usr/bin/env node
// Read-only CLI viewer for privacy-preserving multi-agent-bridge diagnostics.
// Pure Node.js >= 20 ESM, zero external dependencies; never creates stateDir or diagnostics/.
import path from 'node:path';
import {
  ALLOWED_APPS,
  ALLOWED_OPS,
  diagnosticStorageSummary,
  readDiagnosticEvents,
} from '../lib/diagnostics.mjs';
import { isMainModule, releaseOwnCwd } from '../lib/entry-point.mjs';

const DEFAULT_TAIL = 50;
const MAX_TAIL = 500;
const TRACE_RE = /^[0-9a-f]{16}$/;
const DURATION_RE = /^(\d+)(s|m|h|d)$/i;
const APP_SET = new Set(ALLOWED_APPS);
const OP_SET = new Set(ALLOWED_OPS);

const DURATION_UNITS_MS = Object.freeze({
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
});

export function parseDurationMs(value) {
  if (typeof value !== 'string') return null;
  const m = DURATION_RE.exec(value.trim());
  if (!m) return null;
  const amount = Number(m[1]);
  const unit = DURATION_UNITS_MS[m[2].toLowerCase()];
  if (!Number.isSafeInteger(amount) || amount <= 0 || !unit) return null;
  const ms = amount * unit;
  return Number.isSafeInteger(ms) ? ms : null;
}

export function formatBytes(bytes) {
  const n = Number.isFinite(bytes) && bytes >= 0 ? bytes : 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MiB`;
}

export function helpText() {
  return [
    'Usage: node scripts/diagnostics.mjs [options]',
    '',
    'Inspect local privacy-preserving multi-agent-bridge diagnostic logs (read-only).',
    '',
    'Options:',
    `  --tail <N>          Number of most recent events to show (default: ${DEFAULT_TAIL}, max: ${MAX_TAIL})`,
    '  --errors            Show only errors and failed operations (lvl=error or ok=false)',
    '  --trace <16hex>     Filter by 16-character lowercase hex trace ID',
    `  --app <app>         Filter by app (${ALLOWED_APPS.join(', ')})`,
    '  --op <op>           Filter by operation name (e.g. send, list_conversations, bridge_doctor)',
    '  --since <duration>  Show events within a recent window (e.g. 45s, 30m, 2h, 7d)',
    '  --json              Output matching events as JSONL (one JSON object per line)',
    '  --state-dir <path>  Explicit bridge state directory to inspect',
    '  --help, -h          Show this help message',
    '',
    'Environment:',
    '  MULTI_AGENT_BRIDGE_LOG=<level>[,stderr]',
    '    Levels: off | error | warn (default) | info | debug',
    '    Example: MULTI_AGENT_BRIDGE_LOG=debug (or MULTI_AGENT_BRIDGE_LOG=debug,stderr)',
    '',
  ].join('\n');
}

export function parseDiagnosticsArgs(argv) {
  const options = {
    tail: DEFAULT_TAIL,
    errorsOnly: false,
    trace: undefined,
    app: undefined,
    op: undefined,
    sinceMs: undefined,
    json: false,
    stateDir: undefined,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i];
    if (raw === '--help' || raw === '-h') {
      options.help = true;
      continue;
    }
    if (raw === '--errors') {
      options.errorsOnly = true;
      continue;
    }
    if (raw === '--json') {
      options.json = true;
      continue;
    }

    let flag = raw;
    let value;
    const eq = raw.indexOf('=');
    if (eq > 0 && raw.startsWith('--')) {
      flag = raw.slice(0, eq);
      value = raw.slice(eq + 1);
    }

    const takeValue = () => {
      if (value !== undefined) return value;
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${flag}.`);
      i++;
      return argv[i];
    };

    switch (flag) {
      case '--tail': {
        const rawTail = takeValue().trim();
        const parsed = /^\d+$/.test(rawTail) ? Number(rawTail) : NaN;
        if (!Number.isSafeInteger(parsed) || parsed < 1) {
          throw new Error(`Invalid --tail value. Expected a positive integer (1..${MAX_TAIL}).`);
        }
        options.tail = Math.min(MAX_TAIL, parsed);
        break;
      }
      case '--trace': {
        const rawTrace = takeValue().trim().toLowerCase();
        if (!TRACE_RE.test(rawTrace)) {
          throw new Error('Invalid --trace value. Expected a 16-character hex trace ID.');
        }
        options.trace = rawTrace;
        break;
      }
      case '--app': {
        const rawApp = takeValue().trim();
        if (!APP_SET.has(rawApp)) {
          throw new Error(`Invalid --app value. Allowed: ${ALLOWED_APPS.join(', ')}.`);
        }
        options.app = rawApp;
        break;
      }
      case '--op': {
        const rawOp = takeValue().trim();
        if (!OP_SET.has(rawOp)) {
          throw new Error(`Invalid --op value. Allowed: ${ALLOWED_OPS.join(', ')}.`);
        }
        options.op = rawOp;
        break;
      }
      case '--since': {
        const rawSince = takeValue().trim();
        const ms = parseDurationMs(rawSince);
        if (ms === null) {
          throw new Error('Invalid --since duration. Use forms like 45s, 30m, 2h, or 7d.');
        }
        options.sinceMs = ms;
        break;
      }
      case '--state-dir': {
        const rawDir = takeValue();
        if (!rawDir || !rawDir.trim()) throw new Error('Missing value for --state-dir.');
        options.stateDir = rawDir;
        break;
      }
      default:
        throw new Error('Unknown option. Run with --help for usage.');
    }
  }

  return options;
}

function formatEventTime(ts) {
  if (typeof ts !== 'string') return '-';
  return ts.replace('T', ' ').replace(/Z$/, '');
}

function formatEventApp(ev) {
  if (ev.from && ev.app) return `${ev.from}->${ev.app}`;
  return ev.app ?? ev.from ?? '-';
}

function formatEventInfo(ev) {
  const parts = [];
  if (ev.transport) parts.push(`via=${ev.transport}`);
  if (ev.reason) parts.push(`reason=${ev.reason}`);
  if (ev.delivered !== undefined && (ev.delivered !== true || ev.op === 'send')) {
    parts.push(`delivered=${ev.delivered}`);
  }
  if (ev.retry && ev.retry !== 'no') parts.push(`retry=${ev.retry}`);
  if (ev.err_code) parts.push(`err=${ev.err_code}`);
  if (ev.http_status !== undefined) parts.push(`http=${ev.http_status}`);
  if (ev.rpc_code !== undefined) parts.push(`rpc=${ev.rpc_code}`);
  if (ev.exit_code !== undefined) parts.push(`exit=${ev.exit_code}`);
  if (ev.signal) parts.push(`sig=${ev.signal}`);
  if (ev.stderr_class && ev.stderr_class !== 'empty') parts.push(`stderr=${ev.stderr_class}`);
  if (ev.detail) parts.push(`detail=${ev.detail}`);
  if (ev.counts && typeof ev.counts === 'object') {
    const cParts = Object.entries(ev.counts).map(([k, v]) => `${k}=${v}`);
    if (cParts.length > 0) parts.push(`(${cParts.join(',')})`);
  }
  return parts.length > 0 ? parts.join(' ') : '-';
}

export function formatDiagnosticsTable(events, summary) {
  const lines = [];

  if (events.length === 0) {
    lines.push('No matching diagnostic events found.');
  } else {
    const columns = [
      { header: 'TIME (UTC)', align: 'left', value: ev => formatEventTime(ev.ts) },
      { header: 'LVL', align: 'left', value: ev => (ev.lvl ? ev.lvl.toUpperCase() : '-') },
      { header: 'COMP', align: 'left', value: ev => ev.comp ?? '-' },
      { header: 'OP', align: 'left', value: ev => ev.op ?? '-' },
      { header: 'PHASE', align: 'left', value: ev => ev.phase ?? '-' },
      { header: 'APP', align: 'left', value: ev => formatEventApp(ev) },
      { header: 'OK', align: 'left', value: ev => (ev.ok === true ? 'ok' : ev.ok === false ? 'FAIL' : '-') },
      { header: 'MS', align: 'right', value: ev => (typeof ev.ms === 'number' ? `${ev.ms}ms` : '-') },
      { header: 'TRACE', align: 'left', value: ev => ev.trace ?? '-' },
      { header: 'INFO', align: 'left', value: ev => formatEventInfo(ev) },
    ];

    const rows = events.map(ev => columns.map(col => col.value(ev)));
    const widths = columns.map((col, idx) => {
      let max = col.header.length;
      for (const row of rows) {
        if (row[idx].length > max) max = row[idx].length;
      }
      return max;
    });

    const formatRow = cells => cells
      .map((cell, idx) => {
        if (idx === cells.length - 1) return cell;
        return columns[idx].align === 'right'
          ? cell.padStart(widths[idx])
          : cell.padEnd(widths[idx]);
      })
      .join('  ')
      .trimEnd();

    lines.push(formatRow(columns.map(col => col.header)));
    lines.push(widths.map((w, idx) => '-'.repeat(idx === widths.length - 1 ? Math.min(w, 40) : w)).join('  '));
    for (const row of rows) {
      lines.push(formatRow(row));
    }
  }

  lines.push('');
  lines.push(`Segments: ${summary.segmentCount} (${formatBytes(summary.totalBytes)}) | Shown: ${events.length}`);
  lines.push('Hint: set MULTI_AGENT_BRIDGE_LOG=debug (or info, warn, error; append ,stderr to mirror) for full traces.');
  return `${lines.join('\n')}\n`;
}

export function runDiagnosticsCli({
  argv = process.argv.slice(2),
  env = process.env,
  cwd = process.cwd(),
  stdout = process.stdout,
  stderr = process.stderr,
  now = Date.now(),
} = {}) {
  let options;
  try {
    options = parseDiagnosticsArgs(argv);
  } catch (error) {
    stderr.write(`${error.message}\n`);
    return 1;
  }

  if (options.help) {
    stdout.write(helpText());
    return 0;
  }

  const resolvedStateDir = options.stateDir
    ? path.resolve(cwd, options.stateDir)
    : undefined;

  const events = readDiagnosticEvents({
    stateDir: resolvedStateDir,
    env,
    limit: options.tail,
    errorsOnly: options.errorsOnly,
    trace: options.trace,
    app: options.app,
    op: options.op,
    sinceMs: options.sinceMs,
    now,
  });

  if (options.json) {
    for (const ev of events) {
      stdout.write(`${JSON.stringify(ev)}\n`);
    }
    return 0;
  }

  const summary = diagnosticStorageSummary({ stateDir: resolvedStateDir, env });
  stdout.write(formatDiagnosticsTable(events, summary));
  return 0;
}

if (isMainModule(import.meta.url)) {
  const initialCwd = process.cwd();
  releaseOwnCwd(import.meta.url);
  process.stdout.on('error', () => {});
  process.stderr.on('error', () => {});
  process.exitCode = runDiagnosticsCli({ cwd: initialCwd });
}
