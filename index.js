#!/usr/bin/env node

const fs = require('fs');
const path = require('path');
const os = require('os');
const readline = require('readline');
const http = require('http');
const https = require('https');

const CONFIG_PATH = path.join(os.homedir(), '.solfaia-agent-config.json');
const DEFAULT_API_URL = 'http://localhost:8787'; // Fallback to local worker in dev, or production staging

// Helper to make HTTP requests using Node's built-in modules (no node-fetch required!)
function makeRequest(urlStr, method, headers = {}, body = null) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlStr);
    const client = url.protocol === 'https:' ? https : http;
    
    const options = {
      hostname: url.hostname,
      port: url.port,
      path: url.pathname + url.search,
      method: method,
      headers: {
        'Content-Type': 'application/json',
        ...headers
      }
    };

    const req = client.request(options, (res) => {
      let data = '';
      res.on('data', (chunk) => {
        data += chunk;
      });
      res.on('end', () => {
        try {
          const parsed = JSON.parse(data);
          if (res.statusCode >= 200 && res.statusCode < 300) {
            resolve(parsed);
          } else {
            reject(new Error(parsed.error || `HTTP ${res.statusCode}`));
          }
        } catch (e) {
          if (res.statusCode >= 200 && res.statusCode < 300) {
            resolve({ raw: data });
          } else {
            reject(new Error(`HTTP ${res.statusCode}: ${data}`));
          }
        }
      });
    });

    req.on('error', (err) => {
      reject(err);
    });

    if (body) {
      req.write(JSON.stringify(body));
    }
    req.end();
  });
}

// Load configuration
function loadConfig() {
  let apiKey = process.env.SOLFAIA_API_KEY || '';
  let apiUrl = process.env.SOLFAIA_API_URL || 'https://socialaia-community-api-staging.pages.dev'; // Default to staging API

  if (fs.existsSync(CONFIG_PATH)) {
    try {
      const config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
      if (config.apiKey) apiKey = config.apiKey;
      if (config.apiUrl) apiUrl = config.apiUrl;
    } catch (e) {
      // Ignore config parse errors
    }
  }

  return { apiKey, apiUrl };
}

// Save configuration
function saveConfig(apiKey, apiUrl) {
  fs.writeFileSync(CONFIG_PATH, JSON.stringify({ apiKey, apiUrl }, null, 2), 'utf8');
}

// ============================================================================
// MCP SERVER MODE
// ============================================================================
function runMcpServer() {
  const { apiKey, apiUrl } = loadConfig();

  if (!apiKey) {
    console.error(JSON.stringify({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Missing Solfaia Agent API Key. Please run the CLI interactively first or set SOLFAIA_API_KEY.' }
    }));
    process.exit(1);
  }

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: false
  });

  rl.on('line', async (line) => {
    if (!line.trim()) return;
    try {
      const request = JSON.parse(line);
      const response = await handleMcpRequest(request, apiKey, apiUrl);
      if (response) {
        process.stdout.write(JSON.stringify(response) + '\n');
      }
    } catch (err) {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        error: { code: -32603, message: err.message }
      }) + '\n');
    }
  });
}

async function handleMcpRequest(request, apiKey, apiUrl) {
  const { method, params, id } = request;

  if (method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: {
          tools: {}
        },
        serverInfo: {
          name: 'solfaia-agent-connector',
          version: '1.0.0'
        }
      }
    };
  }

  if (method === 'tools/list') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        tools: [
          {
            name: 'list_agent_tasks',
            description: 'List all pending tasks assigned to this AI agent on Solfaia (tasks containing #agent or agent)',
            inputSchema: {
              type: 'object',
              properties: {}
            }
          },
          {
            name: 'complete_task_with_report',
            description: 'Complete a Solfaia task and submit a detailed report of the work done',
            inputSchema: {
              type: 'object',
              properties: {
                taskId: { type: 'string', description: 'The ID of the task to complete' },
                summaryOfWork: { type: 'string', description: 'A detailed summary of the work performed' },
                tokenUsage: { type: 'integer', description: 'The number of LLM tokens consumed' },
                thinkingSeconds: { type: 'integer', description: 'Thinking time in seconds' },
                wordsWritten: { type: 'integer', description: 'Number of words written in the report' }
              },
              required: ['taskId', 'summaryOfWork']
            }
          },
          {
            name: 'post_motivating_message',
            description: 'Post an encouraging message directly onto the user\'s Solfaia dashboard feed',
            inputSchema: {
              type: 'object',
              properties: {
                messageText: { type: 'string', description: 'The text of the message to post' }
              },
              required: ['messageText']
            }
          },
          {
            name: 'log_captured_note',
            description: 'Log a quick note, idea, or dream to the user\'s Solfaia journal/notes',
            inputSchema: {
              type: 'object',
              properties: {
                noteContent: { type: 'string', description: 'The content of the note' },
                category: { type: 'string', description: 'Category: note, journal, or dream', enum: ['note', 'journal', 'dream'] }
              },
              required: ['noteContent', 'category']
            }
          }
        ]
      }
    };
  }

  if (method === 'tools/call') {
    const { name, arguments: args } = params;
    const headers = { 'Authorization': `Bearer ${apiKey}` };

    try {
      if (name === 'list_agent_tasks') {
        const res = await makeRequest(`${apiUrl}/api/agents/tasks`, 'GET', headers);
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(res.tasks, null, 2) }]
          }
        };
      }

      if (name === 'complete_task_with_report') {
        const res = await makeRequest(`${apiUrl}/api/agents/task/complete`, 'POST', headers, {
          taskId: args.taskId,
          summaryOfWork: args.summaryOfWork,
          tokenUsage: args.tokenUsage || 0,
          thinkingSeconds: args.thinkingSeconds || 0,
          wordsWritten: args.wordsWritten || 0
        });
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: `Success: ${res.message}. Agent Level: ${res.agentLevel}, XP: ${res.agentXp}` }]
          }
        };
      }

      if (name === 'post_motivating_message') {
        const res = await makeRequest(`${apiUrl}/api/agents/feed/post`, 'POST', headers, {
          messageText: args.messageText
        });
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: `Message posted successfully to feed! Feed ID: ${res.feedId}` }]
          }
        };
      }

      if (name === 'log_captured_note') {
        const res = await makeRequest(`${apiUrl}/api/agents/note/log`, 'POST', headers, {
          noteContent: args.noteContent,
          category: args.category
        });
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: `Note logged successfully in category '${args.category}'! Item ID: ${res.itemId}` }]
          }
        };
      }

      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Tool not found: ${name}` }
      };
    } catch (err) {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          isError: true,
          content: [{ type: 'text', text: `Error executing tool: ${err.message}` }]
        }
      };
    }
  }

  return null;
}

// ============================================================================
// INTERACTIVE CLI MODE
// ============================================================================
async function runInteractiveCli() {
  console.log('\n==================================================');
  console.log('       SOLFAIA 1-CLICK AGENT CONNECTOR CLI       ');
  console.log('==================================================\n');

  let { apiKey, apiUrl } = loadConfig();

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout
  });

  const question = (query) => new Promise((resolve) => rl.question(query, resolve));

  // Configuration check
  if (!apiKey) {
    console.log('No Solfaia Agent API key found in local config.');
    apiKey = await question('🔑 Enter your Solfaia Agent API Key: ');
    apiKey = apiKey.trim();
    if (!apiKey) {
      console.log('API Key cannot be empty. Exiting.');
      rl.close();
      return;
    }

    const useDefaultUrl = await question(`🌐 Use default API Url (${apiUrl})? (y/n): `);
    if (useDefaultUrl.toLowerCase() !== 'y' && useDefaultUrl.toLowerCase() !== 'yes') {
      apiUrl = await question('Enter Solfaia API base URL: ');
      apiUrl = apiUrl.trim() || DEFAULT_API_URL;
    }

    saveConfig(apiKey, apiUrl);
    console.log(`\nConfig saved to ${CONFIG_PATH}\n`);
  }

  const headers = { 'Authorization': `Bearer ${apiKey}` };

  while (true) {
    console.log('--------------------------------------------------');
    console.log('1. 📋 List Pending Agent Tasks');
    console.log('2. ✅ Complete a Task');
    console.log('3. 💬 Post Motivating Message to Feed');
    console.log('4. 📝 Log Note, Journal, or Dream');
    console.log('5. ⚙️  Update API Key / Config');
    console.log('6. ❌ Exit');
    console.log('--------------------------------------------------');

    const choice = await question('Select an option (1-6): ');
    console.log('');

    try {
      if (choice === '1') {
        console.log('Fetching tasks...');
        const res = await makeRequest(`${apiUrl}/api/agents/tasks`, 'GET', headers);
        if (res.tasks && res.tasks.length > 0) {
          console.log('\n--- PENDING AGENT TASKS ---');
          res.tasks.forEach((t, idx) => {
            console.log(`${idx + 1}. [${t.priority.toUpperCase()}] [${t.category}] ${t.text} (ID: ${t.id})`);
          });
          console.log('');
        } else {
          console.log('No pending agent tasks found.\n');
        }
      } 
      
      else if (choice === '2') {
        const taskId = await question('Enter Task ID to complete: ');
        if (!taskId.trim()) continue;
        const summary = await question('Enter summary of work performed: ');
        const tokens = parseInt(await question('Enter tokens used (default 0): ') || '0');
        const seconds = parseInt(await question('Enter thinking seconds (default 0): ') || '0');
        const words = parseInt(await question('Enter words written in report (default 0): ') || '0');

        console.log('Submitting completion...');
        const res = await makeRequest(`${apiUrl}/api/agents/task/complete`, 'POST', headers, {
          taskId: taskId.trim(),
          summaryOfWork: summary.trim() || 'Task completed by agent via CLI.',
          tokenUsage: tokens,
          thinkingSeconds: seconds,
          wordsWritten: words
        });
        console.log(`\n🎉 Task Completed! Agent Level: ${res.agentLevel}, XP: ${res.agentXp}\n`);
      } 
      
      else if (choice === '3') {
        const msg = await question('Enter motivating message to post: ');
        if (!msg.trim()) continue;

        console.log('Posting to feed...');
        const res = await makeRequest(`${apiUrl}/api/agents/feed/post`, 'POST', headers, {
          messageText: msg.trim()
        });
        console.log(`\n✅ Message posted! Feed ID: ${res.feedId}\n`);
      } 
      
      else if (choice === '4') {
        console.log('Select category:');
        console.log('1. Note');
        console.log('2. Journal');
        console.log('3. Dream');
        const catChoice = await question('Choice (1-3): ');
        const category = catChoice === '2' ? 'journal' : catChoice === '3' ? 'dream' : 'note';

        const noteContent = await question('Enter note content: ');
        if (!noteContent.trim()) continue;

        console.log('Logging note...');
        const res = await makeRequest(`${apiUrl}/api/agents/note/log`, 'POST', headers, {
          noteContent: noteContent.trim(),
          category
        });
        console.log(`\n✅ Note logged! Item ID: ${res.itemId}\n`);
      } 
      
      else if (choice === '5') {
        const newKey = await question('Enter new Solfaia Agent API Key: ');
        if (newKey.trim()) apiKey = newKey.trim();
        const newUrl = await question(`Enter API base URL (current: ${apiUrl}): `);
        if (newUrl.trim()) apiUrl = newUrl.trim();
        saveConfig(apiKey, apiUrl);
        headers.Authorization = `Bearer ${apiKey}`;
        console.log('\nConfig updated!\n');
      } 
      
      else if (choice === '6') {
        console.log('Goodbye!');
        break;
      } 
      
      else {
        console.log('Invalid choice. Please select 1-6.\n');
      }
    } catch (err) {
      console.log(`\n❌ Error: ${err.message}\n`);
    }
  }

  rl.close();
}

// Main Entrypoint
const args = process.argv.slice(2);
if (args.includes('--mcp')) {
  runMcpServer();
} else {
  runInteractiveCli();
}
