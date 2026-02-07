#!/usr/bin/env node
/**
 * General-purpose LSP proxy for typescript-language-server that auto-discovers
 * all tsconfig.json projects at startup and opens one entry file per project.
 * This forces TSServer to load the full workspace so that findReferences and
 * incomingCalls search everywhere, not just the nearest tsconfig's project graph.
 *
 * Architecture:
 *   Claude Code <--stdin/stdout--> this proxy <--stdin/stdout--> typescript-language-server
 *
 * After the client sends `initialized`, this proxy:
 *   1. Walks workspace root(s) to find all tsconfig.json files
 *   2. Picks one entry file per tsconfig.json directory
 *   3. Injects didOpen notifications into the child's stdin
 *   4. Continues as a transparent passthrough
 *
 * Zero npm dependencies. Works with any monorepo layout.
 *
 * Environment variables:
 *   TS_LSP_DEBUG=1        — Log discovery + didOpen to stderr
 *   TS_LSP_MAX_FILES=250  — Cap on files to open during warmup
 *   TS_LSP_BATCH_SIZE=5   — Files per didOpen batch
 *   TS_LSP_BATCH_DELAY=50 — Milliseconds between batches
 */
import { spawn } from 'node:child_process';
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------
const LOG_ENABLED = !!process.env.TS_LSP_DEBUG;
const MAX_FILES = parseInt(process.env.TS_LSP_MAX_FILES, 10) || 250;
const BATCH_SIZE = parseInt(process.env.TS_LSP_BATCH_SIZE, 10) || 5;
const BATCH_DELAY_MS = parseInt(process.env.TS_LSP_BATCH_DELAY, 10) || 50;

const SKIP_DIRS = new Set([
  'node_modules', 'dist', '.git', 'build', 'out', '.next', '.nuxt', '.cache',
  'coverage', '.turbo', '.nx',
]);

const ENTRY_CANDIDATES = [
  'src/index.ts',
  'src/index.dts.ts',
  'src/main.ts',
  'src/index.tsx',
  'src/main.tsx',
  'index.ts',
  'main.ts',
  'index.tsx',
  'main.tsx',
];

const LANG_MAP = {
  '.ts': 'typescript',
  '.tsx': 'typescriptreact',
  '.mts': 'typescript',
  '.cts': 'typescript',
  '.js': 'javascript',
  '.jsx': 'javascriptreact',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
};

function log(...args) {
  if (LOG_ENABLED) {
    process.stderr.write(`[ts-lsp-proxy] ${args.join(' ')}\n`);
  }
}

// ---------------------------------------------------------------------------
// 1. General-purpose tsconfig.json discovery
// ---------------------------------------------------------------------------
function discoverTsconfigDirs(roots) {
  const dirs = [];

  function walk(dir, depth) {
    if (depth > 10) {
      return;
    }
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    let hasTsconfig = false;
    const subdirs = [];

    for (const entry of entries) {
      if (entry.name === 'tsconfig.json' && entry.isFile()) {
        hasTsconfig = true;
      }
      if (entry.isDirectory() && !SKIP_DIRS.has(entry.name) && !entry.name.startsWith('.')) {
        subdirs.push(join(dir, entry.name));
      }
    }

    if (hasTsconfig) {
      dirs.push(dir);
    }

    for (const subdir of subdirs) {
      walk(subdir, depth + 1);
    }
  }

  for (const root of roots) {
    walk(root, 0);
  }

  return dirs;
}

function findEntryFile(dir) {
  for (const candidate of ENTRY_CANDIDATES) {
    const full = join(dir, candidate);
    if (existsSync(full)) {
      return full;
    }
  }

  // Fallback: first .ts/.tsx file in src/
  const srcDir = join(dir, 'src');
  try {
    const files = readdirSync(srcDir, { withFileTypes: true });
    for (const f of files) {
      if (f.isFile() && (f.name.endsWith('.ts') || f.name.endsWith('.tsx')) && !f.name.endsWith('.d.ts')) {
        return join(srcDir, f.name);
      }
    }
  } catch {
    // No src/ directory
  }

  // Fallback: first .ts/.tsx file in the directory itself
  try {
    const files = readdirSync(dir, { withFileTypes: true });
    for (const f of files) {
      if (f.isFile() && (f.name.endsWith('.ts') || f.name.endsWith('.tsx')) && !f.name.endsWith('.d.ts')) {
        return join(dir, f.name);
      }
    }
  } catch {
    // Empty directory
  }

  return null;
}

function getLanguageId(filePath) {
  for (const [ext, lang] of Object.entries(LANG_MAP)) {
    if (filePath.endsWith(ext)) {
      return lang;
    }
  }
  return 'typescript';
}

function discoverEntryFiles(roots) {
  const tsconfigDirs = discoverTsconfigDirs(roots);
  log(`Found ${tsconfigDirs.length} tsconfig.json directories`);

  const entries = [];
  for (const dir of tsconfigDirs) {
    if (entries.length >= MAX_FILES) {
      log(`Reached max files cap (${MAX_FILES}), stopping discovery`);
      break;
    }
    const entry = findEntryFile(dir);
    if (entry) {
      entries.push(entry);
    } else {
      log(`  No entry file found for: ${dir}`);
    }
  }

  log(`Discovered ${entries.length} entry files for warmup`);
  return entries;
}

// ---------------------------------------------------------------------------
// 2. LSP message framing helpers
// ---------------------------------------------------------------------------
function encodeMessage(obj) {
  const body = JSON.stringify(obj);
  return `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;
}

function parseMessages(buf) {
  const messages = [];
  let offset = 0;

  while (offset < buf.length) {
    const headerEnd = buf.indexOf('\r\n\r\n', offset);
    if (headerEnd === -1) {
      break;
    }
    const header = buf.slice(offset, headerEnd).toString();
    const match = header.match(/Content-Length:\s*(\d+)/i);
    if (!match) {
      break;
    }
    const contentLength = parseInt(match[1], 10);
    const bodyStart = headerEnd + 4;
    if (buf.length < bodyStart + contentLength) {
      break;
    }
    const bodyBuf = buf.slice(bodyStart, bodyStart + contentLength);
    offset = bodyStart + contentLength;
    try {
      messages.push(JSON.parse(bodyBuf.toString()));
    } catch {
      // Malformed — skip
    }
  }

  return { messages, remainder: buf.slice(offset) };
}

// ---------------------------------------------------------------------------
// 3. Extract workspace roots from initialize params
// ---------------------------------------------------------------------------
function extractRoots(initializeParams) {
  const roots = [];

  if (initializeParams.workspaceFolders) {
    for (const folder of initializeParams.workspaceFolders) {
      try {
        roots.push(fileURLToPath(folder.uri));
      } catch {
        // Not a file:// URI
      }
    }
  }

  if (roots.length === 0 && initializeParams.rootUri) {
    try {
      roots.push(fileURLToPath(initializeParams.rootUri));
    } catch {
      // Not a file:// URI
    }
  }

  if (roots.length === 0 && initializeParams.rootPath) {
    roots.push(initializeParams.rootPath);
  }

  return roots;
}

// ---------------------------------------------------------------------------
// 4. Main proxy logic
// ---------------------------------------------------------------------------
function main() {
  const child = spawn('typescript-language-server', ['--stdio'], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env },
  });

  child.on('error', (err) => {
    log(`Child process error: ${err.message}`);
    process.exit(1);
  });

  child.on('exit', (code) => {
    log(`Child exited with code ${code}`);
    process.exit(code ?? 1);
  });

  // Forward child stderr to our stderr
  child.stderr.on('data', (chunk) => {
    process.stderr.write(chunk);
  });

  // Child stdout → our stdout (always passthrough)
  child.stdout.on('data', (chunk) => {
    process.stdout.write(chunk);
  });

  // Our stdin → child stdin (intercept initialize + initialized)
  let stdinBuffer = Buffer.alloc(0);
  let warmupDone = false;
  let workspaceRoots = [];

  process.stdin.on('data', (chunk) => {
    if (warmupDone) {
      child.stdin.write(chunk);
      return;
    }

    stdinBuffer = Buffer.concat([stdinBuffer, chunk]);
    const { messages, remainder } = parseMessages(stdinBuffer);
    stdinBuffer = remainder;

    for (let i = 0; i < messages.length; i++) {
      const msg = messages[i];
      child.stdin.write(encodeMessage(msg));

      // Capture workspace roots from the initialize request
      if (msg.method === 'initialize' && msg.params) {
        workspaceRoots = extractRoots(msg.params);
        log(`Workspace roots: ${workspaceRoots.join(', ')}`);
      }

      if (msg.method === 'initialized') {
        log('Received `initialized` — starting warm-up');
        warmupDone = true;

        // Forward remaining messages from this batch
        for (let j = i + 1; j < messages.length; j++) {
          child.stdin.write(encodeMessage(messages[j]));
        }

        startWarmup(child, workspaceRoots);

        // Flush any leftover unparsed buffer
        if (stdinBuffer.length > 0) {
          child.stdin.write(stdinBuffer);
          stdinBuffer = Buffer.alloc(0);
        }
        break;
      }
    }
  });

  process.stdin.on('end', () => {
    child.stdin.end();
  });

  process.on('SIGTERM', () => {
    child.kill('SIGTERM');
  });
  process.on('SIGINT', () => {
    child.kill('SIGINT');
  });
}

// ---------------------------------------------------------------------------
// 5. Warm-up: send didOpen for each discovered entry file
// ---------------------------------------------------------------------------
function startWarmup(child, roots) {
  if (roots.length === 0) {
    log('No workspace roots found — skipping warm-up');
    return;
  }

  const entryFiles = discoverEntryFiles(roots);
  if (entryFiles.length === 0) {
    log('No entry files discovered — skipping warm-up');
    return;
  }

  log(`Sending ${entryFiles.length} didOpen notifications...`);

  let didOpenVersion = 10000;
  let index = 0;

  function sendBatch() {
    const end = Math.min(index + BATCH_SIZE, entryFiles.length);
    for (let i = index; i < end; i++) {
      const filePath = entryFiles[i];
      try {
        const content = readFileSync(filePath, 'utf-8');
        const uri = `file://${filePath}`;
        const languageId = getLanguageId(filePath);
        const notification = {
          jsonrpc: '2.0',
          method: 'textDocument/didOpen',
          params: {
            textDocument: {
              uri,
              languageId,
              version: didOpenVersion++,
              text: content,
            },
          },
        };
        child.stdin.write(encodeMessage(notification));
        log(`  didOpen: ${filePath}`);
      } catch (err) {
        log(`  SKIP (read error): ${filePath} — ${err.message}`);
      }
    }
    index = end;

    if (index < entryFiles.length) {
      setTimeout(sendBatch, BATCH_DELAY_MS);
    } else {
      log(`Warm-up complete: sent ${entryFiles.length} didOpen notifications`);
    }
  }

  // Small delay to let TSServer process the initialized notification first
  setTimeout(sendBatch, 100);
}

main();
