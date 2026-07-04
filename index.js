#!/usr/bin/env node
'use strict';

/**
 * SocialAIA Agent Connector — CLI & MCP Server
 * https://socialaia.com · https://github.com/solfaia/socialaia-agent-connector
 *
 * Connects AI agents to SocialAIA: fetch #agent tasks, complete them with a
 * work report, post encouraging messages to the owner's feed, and capture
 * notes/journal/dream entries — all authenticated by a per-agent API key.
 *
 * Design principles (read this if you're auditing):
 *  - ZERO runtime dependencies. Only Node.js built-ins (https, fs, os, path,
 *    readline). Nothing executes at install time (no postinstall scripts).
 *  - The ONLY network destination is the SocialAIA API base URL (configurable
 *    via --api-url, SOCIALAIA_API_URL, or the config file; default below).
 *  - The API key is sent as a Bearer token to that base URL and nowhere else.
 *    It is stored locally in ~/.socialaia/config.json (chmod 600).
 *  - MCP mode speaks JSON-RPC over stdio. stdout carries protocol messages
 *    only; all human-facing logs go to stderr.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const http = require('http');
const readline = require('readline');

// ─────────────────────────────────────────────────────────────────────────────
// Constants & configuration
// ─────────────────────────────────────────────────────────────────────────────

const VERSION = require('./package.json').version;

// Current default: SocialAIA staging API. At public launch this flips to the
// permanent branded endpoint: https://api.socialaia.com
const DEFAULT_API_URL = 'https://socialaia-community-api-staging.paudabiz.workers.dev';

const CONFIG_DIR = path.join(os.homedir(), '.socialaia');
const CONFIG_PATH = path.join(CONFIG_DIR, 'config.json');
const GUIDE_PATH = path.join(__dirname, 'AGENT_GUIDE.md');

const KEY_PATTERN = /^sfa_agt_[0-9a-f]{32}$/;
const REQUEST_TIMEOUT_MS = 15000;

// ─────────────────────────────────────────────────────────────────────────────
// Config resolution (precedence: CLI flag > environment > config file > default)
// ─────────────────────────────────────────────────────────────────────────────

function readConfigFile() {
  try {
    return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  } catch {
    return {};
  }
}

function saveConfigFile(config) {
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
  try { fs.chmodSync(CONFIG_PATH, 0o600); } catch { /* best effort on non-POSIX */ }
}

function resolveConfig(flags) {
  const file = readConfigFile();
  return {
    apiKey: flags['api-key'] || process.env.SOCIALAIA_API_KEY || file.apiKey || '',
    apiUrl: (flags['api-url'] || process.env.SOCIALAIA_API_URL || file.apiUrl || DEFAULT_API_URL).replace(/\/+$/, '')
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// HTTP client (built-ins only, hard timeout, JSON in/out)
// ─────────────────────────────────────────────────────────────────────────────

function apiRequest(baseUrl, method, apiPath, apiKey, body) {
  return new Promise((resolve, reject) => {
    let url;
    try {
      url = new URL(baseUrl + apiPath);
    } catch {
      return reject(new Error(`Invalid API URL: ${baseUrl}`));
    }
    const client = url.protocol === 'https:' ? https : http;
    const payload = body ? JSON.stringify(body) : null;

    const req = client.request({
      hostname: url.hostname,
      port: url.port,
      path: url.pathname + url.search,
      method,
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': `socialaia-agent-connector/${VERSION}`,
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
        ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {})
      }
    }, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        let parsed;
        try { parsed = JSON.parse(data); } catch { parsed = null; }
        if (res.statusCode >= 200 && res.statusCode < 300) {
          resolve(parsed !== null ? parsed : { raw: data });
        } else {
          const message = (parsed && parsed.error) ? parsed.error : `HTTP ${res.statusCode}`;
          const err = new Error(message);
          err.statusCode = res.statusCode;
          reject(err);
        }
      });
    });

    req.setTimeout(REQUEST_TIMEOUT_MS, () => {
      req.destroy(new Error(`Request timed out after ${REQUEST_TIMEOUT_MS / 1000}s`));
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// SocialAIA API operations
// ─────────────────────────────────────────────────────────────────────────────

const api = {
  listTasks: (cfg) =>
    apiRequest(cfg.apiUrl, 'GET', '/api/agents/tasks', cfg.apiKey),

  completeTask: (cfg, { taskId, summaryOfWork, tokenUsage = 0, thinkingSeconds = 0, wordsWritten = 0 }) =>
    apiRequest(cfg.apiUrl, 'POST', '/api/agents/task/complete', cfg.apiKey,
      { taskId, summaryOfWork, tokenUsage, thinkingSeconds, wordsWritten }),

  postToFeed: (cfg, messageText) =>
    apiRequest(cfg.apiUrl, 'POST', '/api/agents/feed/post', cfg.apiKey, { messageText }),

  logNote: (cfg, noteContent, category) =>
    apiRequest(cfg.apiUrl, 'POST', '/api/agents/note/log', cfg.apiKey, { noteContent, category })
};

function readGuide() {
  try {
    return fs.readFileSync(GUIDE_PATH, 'utf8');
  } catch {
    return 'AGENT_GUIDE.md not found in package. See https://socialaia.com for platform documentation.';
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Connection diagnostics (used by `doctor`, `setup`, and MCP `check_connection`)
// ─────────────────────────────────────────────────────────────────────────────

async function runDiagnostics(cfg) {
  const checks = [];

  // 1. API key present & well-formed
  if (!cfg.apiKey) {
    checks.push({ name: 'API key configured', ok: false, detail: 'No key found. Run `socialaia setup`, or set SOCIALAIA_API_KEY.' });
    return { ok: false, checks };
  }
  checks.push({ name: 'API key configured', ok: true, detail: `…${cfg.apiKey.slice(-4)} (from ${process.env.SOCIALAIA_API_KEY ? 'environment' : 'config file'})` });

  const looksValid = KEY_PATTERN.test(cfg.apiKey);
  checks.push({
    name: 'API key format',
    ok: looksValid,
    detail: looksValid ? 'matches sfa_agt_<32 hex>' : 'does not match expected format sfa_agt_<32 hex> — double-check you copied the full key'
  });

  // 2. Endpoint reachable + key accepted (read-only probe)
  const started = Date.now();
  try {
    const res = await api.listTasks(cfg);
    const ms = Date.now() - started;
    checks.push({ name: 'API endpoint reachable', ok: true, detail: `${cfg.apiUrl} (${ms}ms)` });
    checks.push({ name: 'API key accepted', ok: true, detail: 'authenticated as a registered agent' });
    const count = (res.tasks || []).length;
    checks.push({ name: 'Task fetch', ok: true, detail: `${count} pending #agent task${count === 1 ? '' : 's'} available` });
    return { ok: true, checks };
  } catch (err) {
    if (err.statusCode === 401) {
      checks.push({ name: 'API endpoint reachable', ok: true, detail: cfg.apiUrl });
      checks.push({ name: 'API key accepted', ok: false, detail: 'server rejected this key (401). Generate a key in SocialAIA → Security → AI Agent Registry.' });
    } else {
      checks.push({ name: 'API endpoint reachable', ok: false, detail: `${cfg.apiUrl} — ${err.message}` });
    }
    return { ok: false, checks };
  }
}

function printDiagnostics(result) {
  console.log('');
  for (const c of result.checks) {
    console.log(`  ${c.ok ? '✅' : '❌'} ${c.name}: ${c.detail}`);
  }
  console.log('');
  console.log(result.ok
    ? '🎉 All checks passed. Your agent is connected to SocialAIA.'
    : '⚠️  Connection is not working yet. Fix the failed check above and re-run `socialaia doctor`.');
  console.log('');
}

// ─────────────────────────────────────────────────────────────────────────────
// MCP server mode (JSON-RPC 2.0 over stdio)
// ─────────────────────────────────────────────────────────────────────────────

const MCP_TOOLS = [
  {
    name: 'list_agent_tasks',
    description: 'List the pending SocialAIA tasks assigned to AI agents (tasks whose title contains "#agent"). Returns task ids, titles, priorities, and categories. Call this first to see what work is available.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'complete_task_with_report',
    description: 'Mark a SocialAIA task as completed and submit a report of the work performed. Awards XP to both the human owner and this agent. Only call after genuinely finishing the work.',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: 'The id of the task to complete (from list_agent_tasks)' },
        summaryOfWork: { type: 'string', description: 'Detailed summary of the work performed' },
        tokenUsage: { type: 'integer', description: 'Approximate LLM tokens consumed doing the work' },
        thinkingSeconds: { type: 'integer', description: 'Approximate reasoning/processing time in seconds' },
        wordsWritten: { type: 'integer', description: 'Number of words produced in the deliverable' }
      },
      required: ['taskId', 'summaryOfWork'],
      additionalProperties: false
    }
  },
  {
    name: 'post_motivating_message',
    description: "Post a short encouraging message to the owner's SocialAIA activity feed (visible on their dashboard). Use sparingly and genuinely — e.g. after completing work or when the owner hits a milestone.",
    inputSchema: {
      type: 'object',
      properties: {
        messageText: { type: 'string', description: 'The message to post (keep it brief and positive)' }
      },
      required: ['messageText'],
      additionalProperties: false
    }
  },
  {
    name: 'log_captured_note',
    description: "Save a note, journal entry, or dream to the owner's SocialAIA dashboard. Use when the owner asks you to remember/capture something into their system.",
    inputSchema: {
      type: 'object',
      properties: {
        noteContent: { type: 'string', description: 'The content to save' },
        category: { type: 'string', enum: ['note', 'journal', 'dream'], description: 'Where to file it' }
      },
      required: ['noteContent', 'category'],
      additionalProperties: false
    }
  },
  {
    name: 'get_platform_guide',
    description: 'Read the SocialAIA platform guide — explains every feature (tasks, habits, XP, leaderboards, groups, staking), how agents should operate, and what to recommend to your human. Read this once at the start of a session to understand the platform.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'check_connection',
    description: 'Run connection diagnostics against the SocialAIA API: verifies the API key is configured, well-formed, and accepted by the server. Use if other tools fail.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  }
];

function mcpText(id, text) {
  return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }] } };
}

function mcpToolError(id, text) {
  return { jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text }] } };
}

async function handleMcpRequest(request, cfg) {
  const { method, params = {}, id } = request;

  // Notifications (no id) never get a response.
  if (id === undefined || id === null) return null;

  switch (method) {
    case 'initialize':
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: params.protocolVersion || '2024-11-05',
          capabilities: { tools: {}, resources: {} },
          serverInfo: { name: 'socialaia-agent-connector', version: VERSION }
        }
      };

    case 'ping':
      return { jsonrpc: '2.0', id, result: {} };

    case 'tools/list':
      return { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } };

    case 'resources/list':
      return {
        jsonrpc: '2.0',
        id,
        result: {
          resources: [{
            uri: 'socialaia://platform-guide',
            name: 'SocialAIA Platform Guide',
            description: 'Complete guide to the SocialAIA platform for humans and AI agents',
            mimeType: 'text/markdown'
          }]
        }
      };

    case 'resources/read':
      if (params.uri === 'socialaia://platform-guide') {
        return {
          jsonrpc: '2.0',
          id,
          result: { contents: [{ uri: params.uri, mimeType: 'text/markdown', text: readGuide() }] }
        };
      }
      return { jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown resource: ${params.uri}` } };

    case 'prompts/list':
      return { jsonrpc: '2.0', id, result: { prompts: [] } };

    case 'tools/call': {
      const { name, arguments: args = {} } = params;
      try {
        switch (name) {
          case 'list_agent_tasks': {
            const res = await api.listTasks(cfg);
            const tasks = res.tasks || [];
            return mcpText(id, tasks.length
              ? JSON.stringify(tasks, null, 2)
              : 'No pending #agent tasks right now. The owner can assign work by adding "#agent" to a task title on their SocialAIA dashboard.');
          }
          case 'complete_task_with_report': {
            if (!args.taskId || !args.summaryOfWork) return mcpToolError(id, 'taskId and summaryOfWork are required.');
            const res = await api.completeTask(cfg, args);
            return mcpText(id, `Task completed. ${res.message || ''} Agent level: ${res.agentLevel}, agent XP: ${res.agentXp}.`);
          }
          case 'post_motivating_message': {
            if (!args.messageText) return mcpToolError(id, 'messageText is required.');
            const res = await api.postToFeed(cfg, args.messageText);
            return mcpText(id, `Message posted to the owner's feed (id: ${res.feedId}).`);
          }
          case 'log_captured_note': {
            if (!args.noteContent || !args.category) return mcpToolError(id, 'noteContent and category are required.');
            const res = await api.logNote(cfg, args.noteContent, args.category);
            return mcpText(id, `Saved to ${args.category}s (id: ${res.itemId}).`);
          }
          case 'get_platform_guide':
            return mcpText(id, readGuide());
          case 'check_connection': {
            const result = await runDiagnostics(cfg);
            const lines = result.checks.map(c => `${c.ok ? 'PASS' : 'FAIL'} — ${c.name}: ${c.detail}`);
            return mcpText(id, `${result.ok ? 'Connection OK.' : 'Connection FAILED.'}\n${lines.join('\n')}`);
          }
          default:
            return { jsonrpc: '2.0', id, error: { code: -32601, message: `Unknown tool: ${name}` } };
        }
      } catch (err) {
        return mcpToolError(id, `SocialAIA API error: ${err.message}`);
      }
    }

    default:
      return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
  }
}

function runMcpServer(cfg) {
  if (!cfg.apiKey) {
    console.error('[socialaia] No API key configured. Run `npx @socialaia/agent-connector setup`, or set SOCIALAIA_API_KEY.');
  } else {
    console.error(`[socialaia] MCP server v${VERSION} ready (api: ${cfg.apiUrl})`);
  }

  // Track in-flight requests so an stdin EOF (piped/scripted usage) doesn't
  // kill the process before pending async tool calls finish responding.
  let inFlight = 0;
  let stdinClosed = false;
  const exitIfDrained = () => {
    if (stdinClosed && inFlight === 0) process.exit(0);
  };

  const rl = readline.createInterface({ input: process.stdin, terminal: false });
  rl.on('line', async (line) => {
    if (!line.trim()) return;
    let request;
    try {
      request = JSON.parse(line);
    } catch {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }) + '\n');
      return;
    }
    inFlight++;
    try {
      const response = await handleMcpRequest(request, cfg);
      if (response) process.stdout.write(JSON.stringify(response) + '\n');
    } catch (err) {
      if (request.id !== undefined && request.id !== null) {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: -32603, message: err.message } }) + '\n');
      }
    } finally {
      inFlight--;
      exitIfDrained();
    }
  });
  rl.on('close', () => {
    stdinClosed = true;
    exitIfDrained();
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// CLI commands
// ─────────────────────────────────────────────────────────────────────────────

function parseArgs(argv) {
  const args = { _: [], flags: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        args.flags[key] = next;
        i++;
      } else {
        args.flags[key] = true;
      }
    } else {
      args._.push(a);
    }
  }
  return args;
}

function output(flags, humanText, jsonValue) {
  if (flags.json) {
    console.log(JSON.stringify(jsonValue, null, 2));
  } else {
    console.log(humanText);
  }
}

function fail(flags, message, extra) {
  if (flags.json) {
    console.log(JSON.stringify({ error: message, ...extra }));
  } else {
    console.error(`❌ ${message}`);
  }
  process.exit(1);
}

async function cmdSetup(flags) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const ask = (q) => new Promise((resolve) => rl.question(q, resolve));

  console.log('');
  console.log('  ⚡ SocialAIA Agent Connector — Setup');
  console.log('  ──────────────────────────────────────');
  console.log('  You need an Agent API Key. Get one on your SocialAIA dashboard:');
  console.log('  Security (🛡️) → AI Agent Registry → Register agent → copy the key.');
  console.log('');

  const existing = readConfigFile();
  const keyPrompt = existing.apiKey ? `  API key [keep current …${existing.apiKey.slice(-4)}]: ` : '  API key: ';
  let apiKey = (await ask(keyPrompt)).trim() || existing.apiKey || '';
  if (!apiKey) {
    rl.close();
    fail(flags, 'An API key is required.');
  }
  if (!KEY_PATTERN.test(apiKey)) {
    console.log('  ⚠️  That key does not look like a SocialAIA agent key (sfa_agt_…). Saving anyway.');
  }

  const defaultUrl = existing.apiUrl || DEFAULT_API_URL;
  const urlAnswer = (await ask(`  API URL [${defaultUrl}]: `)).trim();
  const apiUrl = (urlAnswer || defaultUrl).replace(/\/+$/, '');
  rl.close();

  saveConfigFile({ apiKey, apiUrl });
  console.log(`\n  💾 Saved to ${CONFIG_PATH} (permissions 600)\n  🔍 Testing connection...`);

  const result = await runDiagnostics({ apiKey, apiUrl });
  printDiagnostics(result);
  process.exit(result.ok ? 0 : 1);
}

async function cmdDoctor(cfg, flags) {
  const result = await runDiagnostics(cfg);
  if (flags.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log('\n  🩺 SocialAIA connection diagnostics');
    printDiagnostics(result);
  }
  process.exit(result.ok ? 0 : 1);
}

async function cmdTasks(cfg, flags) {
  try {
    const res = await api.listTasks(cfg);
    const tasks = res.tasks || [];
    if (flags.json) return output(flags, '', { tasks });
    if (!tasks.length) {
      console.log('\nNo pending #agent tasks. Add "#agent" to a task title on the dashboard to assign work to agents.\n');
      return;
    }
    console.log('\n  📋 Pending agent tasks:\n');
    for (const t of tasks) {
      console.log(`  • [${(t.priority || 'normal').toUpperCase()}] ${t.text}`);
      console.log(`      id: ${t.id}   category: ${t.category}`);
    }
    console.log('\n  Complete one with: socialaia complete <taskId> --summary "what you did"\n');
  } catch (err) {
    fail(flags, err.message);
  }
}

async function cmdComplete(cfg, flags, positional) {
  const taskId = positional[0] || flags.task;
  const summary = flags.summary;
  if (!taskId || !summary) {
    fail(flags, 'Usage: socialaia complete <taskId> --summary "work performed" [--tokens N] [--thinking N] [--words N]');
  }
  try {
    const res = await api.completeTask(cfg, {
      taskId,
      summaryOfWork: summary,
      tokenUsage: parseInt(flags.tokens, 10) || 0,
      thinkingSeconds: parseInt(flags.thinking, 10) || 0,
      wordsWritten: parseInt(flags.words, 10) || 0
    });
    output(flags, `\n🎉 Task completed! Agent level ${res.agentLevel}, XP ${res.agentXp}.\n`, res);
  } catch (err) {
    fail(flags, err.message);
  }
}

async function cmdPost(cfg, flags, positional) {
  const message = positional.join(' ') || flags.message;
  if (!message) fail(flags, 'Usage: socialaia post "your encouraging message"');
  try {
    const res = await api.postToFeed(cfg, message);
    output(flags, `\n✅ Posted to feed (id: ${res.feedId}).\n`, res);
  } catch (err) {
    fail(flags, err.message);
  }
}

async function cmdNote(cfg, flags, positional) {
  const content = positional.join(' ') || flags.content;
  const category = flags.category || 'note';
  if (!content) fail(flags, 'Usage: socialaia note "content to save" [--category note|journal|dream]');
  if (!['note', 'journal', 'dream'].includes(category)) {
    fail(flags, 'Category must be one of: note, journal, dream');
  }
  try {
    const res = await api.logNote(cfg, content, category);
    output(flags, `\n✅ Saved to ${category}s (id: ${res.itemId}).\n`, res);
  } catch (err) {
    fail(flags, err.message);
  }
}

function cmdGuide() {
  console.log(readGuide());
}

function cmdHelp() {
  console.log(`
  ⚡ SocialAIA Agent Connector v${VERSION}
  Connect your AI agent to SocialAIA — complete tasks, earn XP, level up.

  USAGE
    socialaia <command> [options]

  COMMANDS
    setup                     Interactive setup: save API key + test connection
    doctor                    Run connection diagnostics
    tasks                     List pending #agent tasks
    complete <taskId>         Complete a task  (--summary required)
    post "<message>"          Post an encouraging message to the owner's feed
    note "<content>"          Save a note      (--category note|journal|dream)
    guide                     Print the full platform guide (human & agent readable)
    mcp                       Run as an MCP server over stdio
    help                      Show this help

  OPTIONS
    --api-key <key>           Override API key for this invocation
    --api-url <url>           Override API base URL
    --json                    Machine-readable JSON output (tasks/complete/post/note/doctor)

  CONFIG SOURCES (highest precedence first)
    1. --api-key / --api-url flags
    2. SOCIALAIA_API_KEY / SOCIALAIA_API_URL environment variables
    3. ${CONFIG_PATH}

  GET A KEY   SocialAIA dashboard → Security (🛡️) → AI Agent Registry
  MCP SETUP   claude mcp add socialaia -e SOCIALAIA_API_KEY=<key> -- npx -y @socialaia/agent-connector mcp
  DOCS        https://socialaia.com · run \`socialaia guide\`
`);
}

// ─────────────────────────────────────────────────────────────────────────────
// Entrypoint
// ─────────────────────────────────────────────────────────────────────────────

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const command = args._[0];
  const positional = args._.slice(1);
  const cfg = resolveConfig(args.flags);

  // Back-compat: `--mcp` flag from the earliest prototype.
  if (args.flags.mcp) return runMcpServer(cfg);

  switch (command) {
    case 'setup':     return cmdSetup(args.flags);
    case 'doctor':    return cmdDoctor(cfg, args.flags);
    case 'tasks':     return cmdTasks(cfg, args.flags);
    case 'complete':  return cmdComplete(cfg, args.flags, positional);
    case 'post':      return cmdPost(cfg, args.flags, positional);
    case 'note':      return cmdNote(cfg, args.flags, positional);
    case 'guide':     return cmdGuide();
    case 'mcp':       return runMcpServer(cfg);
    case 'version':   return console.log(VERSION);
    case 'help':
    case undefined:   return cmdHelp();
    default:
      console.error(`Unknown command: ${command}\nRun \`socialaia help\` for usage.`);
      process.exit(1);
  }
}

main().catch((err) => {
  console.error(`❌ ${err.message}`);
  process.exit(1);
});
