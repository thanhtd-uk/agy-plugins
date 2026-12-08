import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { copyRuntimeFiles } from '../scripts/install.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = path.resolve(__dirname, '..');
const SERVER_PATH = path.join(PLUGIN_ROOT, 'src', 'mcp-server.mjs');
const FAKE_CODEX_PATH = path.join(PLUGIN_ROOT, 'test', 'fixtures', 'fake-codex.mjs');

class McpClient {
  constructor(env) {
    const cleanEnv = { ...process.env };
    for (const key of [
      'CODEX_BRIDGE_MODEL',
      'CODEX_BRIDGE_DEFAULT_PROFILE',
      'CODEX_BRIDGE_FAST_MODEL',
      'CODEX_BRIDGE_FAST_EFFORT',
      'CODEX_BRIDGE_DEEP_MODEL',
      'CODEX_BRIDGE_DEEP_EFFORT',
    ]) {
      delete cleanEnv[key];
    }
    this.child = spawn(process.execPath, [SERVER_PATH], {
      cwd: PLUGIN_ROOT,
      env: { ...cleanEnv, ...env },
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.nextId = 1;
    this.pending = new Map();
    this.buf = '';
    this.stderr = '';

    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (chunk) => {
      this.buf += chunk;
      const lines = this.buf.split(/\r?\n/);
      this.buf = lines.pop() ?? '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const msg = JSON.parse(trimmed);
        if (Array.isArray(msg) || (msg.id === null && this.pending.has('__batch__'))) {
          const resolver = this.pending.get('__batch__');
          if (resolver) {
            this.pending.delete('__batch__');
            resolver(msg);
          }
          continue;
        }
        const resolver = this.pending.get(msg.id);
        if (resolver) {
          this.pending.delete(msg.id);
          resolver(msg);
        }
      }
    });

    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', (chunk) => {
      this.stderr += chunk;
    });
  }

  request(method, params = {}) {
    const id = this.nextId++;
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`RPC timeout for ${method} (stderr=${this.stderr})`));
      }, 15000);
      this.pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      this.child.stdin.write(payload, 'utf8');
    });
  }

  requestBatch(items) {
    const payload = JSON.stringify(items) + '\n';
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete('__batch__');
        reject(new Error(`Batch RPC timeout (stderr=${this.stderr})`));
      }, 15000);
      this.pending.set('__batch__', (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      this.child.stdin.write(payload, 'utf8');
    });
  }

  async callTool(name, args) {
    const res = await this.request('tools/call', { name, arguments: args });
    assert.ok(!res.error, `Unexpected JSON-RPC error: ${JSON.stringify(res.error)}`);
    const text = res.result?.content?.[0]?.text ?? '{}';
    return {
      isError: Boolean(res.result?.isError),
      data: JSON.parse(text),
    };
  }

  async close() {
    this.child.stdin.end();
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.child.kill();
        resolve();
      }, 3000);
      this.child.on('close', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}

function makeWorktreeDir(prefix, withGit = false) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  if (withGit) {
    execFileSync('git', ['init'], { cwd: dir, windowsHide: true, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], {
      cwd: dir,
      windowsHide: true,
      stdio: 'ignore',
    });
    execFileSync('git', ['config', 'user.name', 'Test User'], {
      cwd: dir,
      windowsHide: true,
      stdio: 'ignore',
    });
    fs.writeFileSync(path.join(dir, 'app.js'), 'console.log(1);\n', 'utf8');
    execFileSync('git', ['add', 'app.js'], { cwd: dir, windowsHide: true, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], {
      cwd: dir,
      windowsHide: true,
      stdio: 'ignore',
    });
  }
  return dir;
}

test('MCP integration: Content-Length frames count UTF-8 bytes over stdio', () => {
  const requests = [
    {
      id: 'khởi tạo 🚀',
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        clientInfo: { name: 'Tiếng Việt 🌏', version: '1.0' },
      },
    },
    { id: 'kiểm tra 🏓', method: 'ping', params: { message: 'Xin chào 👋' } },
  ];
  const frames = requests.map((request) => {
    const json = JSON.stringify({ jsonrpc: '2.0', ...request });
    const length = Buffer.byteLength(json, 'utf8');
    assert.ok(length > json.length);
    return `Content-Length: ${length}\r\n\r\n${json}`;
  });
  let output = execFileSync(process.execPath, [SERVER_PATH], {
    cwd: PLUGIN_ROOT,
    input: frames.join(''),
    timeout: 15000,
    windowsHide: true,
  });

  const responses = requests.map(({ id }) => {
    const headerEnd = output.indexOf('\r\n\r\n');
    assert.ok(headerEnd >= 0, 'Missing response header terminator');
    const header = output.subarray(0, headerEnd).toString('ascii');
    assert.match(header, /^Content-Length: \d+$/i);
    const length = Number(header.split(':')[1]);
    const body = output.toString('utf8', headerEnd + 4, headerEnd + 4 + length);
    const byteLen = Buffer.byteLength(body, 'utf8');
    assert.equal(length, byteLen, 'Content-Length must match the response JSON byte length');
    assert.ok(byteLen > body.length, 'Expected multi-byte UTF-8 in the response JSON');
    const response = JSON.parse(body);
    assert.equal(response.jsonrpc, '2.0');
    assert.equal(response.id, id);
    output = output.subarray(headerEnd + 4 + length);
    return response;
  });
  assert.equal(output.length, 0, 'Unexpected bytes after the ping response');
  assert.equal(responses[0].result.protocolVersion, '2025-03-26');
  assert.deepEqual(responses[1].result, {});
});

test('MCP integration: full lifecycle over stdio', async () => {
  const sandboxDir = makeWorktreeDir('cb-int-work-', true);
  const stateDir = makeWorktreeDir('cb-int-state-', false);
  const logFile = path.join(stateDir, 'fake-codex.jsonl');
  const ledgerFile = path.join(stateDir, 'sessions.json');
  const configFile = path.join(stateDir, 'config.json');
  const runtimeStateFile = path.join(stateDir, 'runtime-state.json');
  const codexHomeDir = path.join(stateDir, 'codex-home');
  const authVaultDir = path.join(stateDir, 'auth-vault');
  fs.mkdirSync(codexHomeDir, { recursive: true });
  const makeJwt = (email, acct) => {
    const h = Buffer.from(JSON.stringify({ alg: 'RS256' })).toString('base64url');
    const p = Buffer.from(
      JSON.stringify({ email, sub: `sub-${acct}`, 'https://api.openai.com/auth': { chatgpt_account_id: acct } })
    ).toString('base64url');
    return JSON.stringify({ tokens: { id_token: `${h}.${p}.s`, access_token: `${h}.${p}.a` } });
  };
  fs.writeFileSync(path.join(codexHomeDir, 'auth.json'), makeJwt('int1@example.com', 'acct-int-1'), 'utf8');

  const tmpFilesBefore = new Set(
    fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith('codex-bridge-'))
  );

  // Separate connection checks unsupported protocol negotiation, duplicate initialize rejection, and 2025-11-25 batch gating
  try {
    const latestClient = new McpClient({
      CODEX_BRIDGE_TEST_MODE: '1',
      CODEX_BRIDGE_BIN: process.execPath,
      CODEX_BRIDGE_BIN_ARGS_PREFIX: JSON.stringify([FAKE_CODEX_PATH]),
      CODEX_BRIDGE_SESSION_STORE: ledgerFile,
      CODEX_BRIDGE_CONFIG_PATH: configFile,
      CODEX_BRIDGE_STATE_PATH: runtimeStateFile,
      CODEX_BRIDGE_AUTH_VAULT: authVaultDir,
      CODEX_HOME: codexHomeDir,
      CODEX_BRIDGE_MAX_JOBS: '3',
    });
    try {
      const badInit = await latestClient.request('initialize', { protocolVersion: 12345 });
      assert.equal(badInit.error.code, -32602);

      const initUnsupported = await latestClient.request('initialize', {
        protocolVersion: '2099-01-01',
      });
      assert.equal(initUnsupported.result.protocolVersion, '2025-11-25');

      const duplicateInit = await latestClient.request('initialize', {
        protocolVersion: '2025-03-26',
      });
      assert.equal(duplicateInit.error.code, -32600);
      assert.match(duplicateInit.error.message, /already initialized/i);

      const rejectedBatch = await latestClient.requestBatch([
        { jsonrpc: '2.0', id: 900, method: 'ping', params: {} },
      ]);
      assert.equal(rejectedBatch.error.code, -32600);
      assert.match(rejectedBatch.error.message, /batching is not supported/i);
    } finally {
      await latestClient.close();
    }
  } catch (err) {
    fs.rmSync(sandboxDir, { recursive: true, force: true });
    fs.rmSync(stateDir, { recursive: true, force: true });
    throw err;
  }

  const client = new McpClient({
    CODEX_BRIDGE_TEST_MODE: '1',
    CODEX_BRIDGE_BIN: process.execPath,
    CODEX_BRIDGE_BIN_ARGS_PREFIX: JSON.stringify([FAKE_CODEX_PATH]),
    CODEX_BRIDGE_SESSION_STORE: ledgerFile,
    CODEX_BRIDGE_CONFIG_PATH: configFile,
    CODEX_BRIDGE_STATE_PATH: runtimeStateFile,
    CODEX_BRIDGE_AUTH_VAULT: authVaultDir,
    CODEX_HOME: codexHomeDir,
    CODEX_BRIDGE_MAX_JOBS: '3',
    FAKE_CODEX_LOG_FILE: logFile,
  });

  try {
    // 1. initialize (2025-03-26) + capabilities.resources + tools/list + resources + batch dispatch
    const init = await client.request('initialize', { protocolVersion: '2025-03-26' });
    assert.equal(init.result.protocolVersion, '2025-03-26');
    assert.equal(init.result.serverInfo.name, 'codex-bridge');
    assert.deepEqual(init.result.capabilities, { tools: {}, resources: {} });
    const listRes = await client.request('tools/list');
    assert.deepEqual(
      listRes.result.tools.map((t) => t.name),
      [
        'codex_exec',
        'codex_review',
        'codex_job',
        'codex_session',
        'open_codex_panel',
        'codex_config',
        'codex_account',
        'app_get_state',
        'app_save_config',
        'app_account_status',
        'app_account_init',
        'app_account_dry_run',
        'app_account_switch',
        'app_account_recover',
        'app_get_usage',
        'app_manage_job',
        'app_manage_session',
        'app_check_update',
        'app_apply_update',
      ]
    );
    assert.deepEqual(listRes.result.tools[0].inputSchema.properties.profile.enum, ['fast', 'deep']);
    assert.deepEqual(listRes.result.tools[1].inputSchema.properties.profile.enum, ['fast', 'deep']);
    const accountTool = listRes.result.tools.find((t) => t.name === 'codex_account');
    assert.deepEqual(accountTool.inputSchema.properties.action.enum, ['status', 'list']);
    const panelTool = listRes.result.tools.find((t) => t.name === 'open_codex_panel');
    assert.equal(panelTool._meta.ui.resourceUri, 'ui://codex-bridge/panel.html');
    assert.equal(panelTool._meta['com.google.antigravity/ui'].entrypoints.length, 2);
    for (const appToolName of [
      'app_get_state',
      'app_save_config',
      'app_account_status',
      'app_account_init',
      'app_account_dry_run',
      'app_account_switch',
      'app_account_recover',
      'app_get_usage',
      'app_manage_job',
      'app_manage_session',
      'app_check_update',
      'app_apply_update',
    ]) {
      const appTool = listRes.result.tools.find((t) => t.name === appToolName);
      assert.deepEqual(appTool._meta.ui.visibility, ['app']);
    }

    const resList = await client.request('resources/list');
    assert.equal(resList.result.resources.length, 1);
    assert.equal(resList.result.resources[0].uri, 'ui://codex-bridge/panel.html');
    assert.equal(resList.result.resources[0].mimeType, 'text/html;profile=mcp-app');

    const resRead = await client.request('resources/read', { uri: 'ui://codex-bridge/panel.html' });
    assert.equal(resRead.result.contents[0].mimeType, 'text/html;profile=mcp-app');
    assert.equal(resRead.result.contents[0]._meta.ui.prefersBorder, false);
    assert.match(resRead.result.contents[0].text, /<!DOCTYPE html>/i);
    assert.match(resRead.result.contents[0].text, /btn-check-update/);
    assert.match(resRead.result.contents[0].text, /sec-jobs-sessions/);
    assert.match(resRead.result.contents[0].text, /btn-refresh-jobs/);
    assert.match(resRead.result.contents[0].text, /hdr-running-pill/);
    assert.equal(resRead.result.contents[0].text.includes('btn-notify-chat'), false);

    const batchRes = await client.requestBatch([
      { jsonrpc: '2.0', id: 901, method: 'ping', params: {} },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0' },
      { method: 'initialize' },
      { jsonrpc: '2.0', id: 902, method: 'initialize', params: { protocolVersion: '2025-11-25' } },
      { jsonrpc: '2.0', id: 903, method: 'tools/list', params: {} },
    ]);
    assert.equal(Array.isArray(batchRes), true);
    assert.equal(batchRes.length, 5);
    assert.equal(batchRes[0].id, 901);
    assert.equal(batchRes[1].id, null);
    assert.equal(batchRes[1].error.code, -32600);
    assert.equal(batchRes[2].id, null);
    assert.equal(batchRes[2].error.code, -32600);
    assert.equal(batchRes[3].id, 902);
    assert.equal(batchRes[3].error.code, -32600);
    assert.match(batchRes[3].error.message, /initialize cannot be sent inside a json-rpc batch/i);
    assert.equal(batchRes[4].id, 903);

    // 2. Sync codex_exec with > 12KB stdin prompt (exceeds Windows 8191-char CLI limit)
    const bigPrompt = `[SCENARIO:fast_exec] ` + 'Z'.repeat(12500);
    const fast = await client.callTool('codex_exec', {
      cwd: sandboxDir,
      prompt: bigPrompt,
      focus_files: ['app.js:1-1'],
    });
    assert.equal(fast.isError, false);
    assert.equal(fast.data.status, 'completed');
    assert.equal(fast.data.profile, 'fast');
    assert.equal(fast.data.model, 'gpt-6.2-sol');
    assert.equal(fast.data.reasoning_effort, 'high');
    assert.equal(fast.data.session_id, undefined);
    assert.match(fast.data.output, /stdinBytes=/);
    const logs1 = fs.readFileSync(logFile, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
    assert.ok(logs1[0].stdinBytes > 12500);
    assert.ok(logs1[0].argv.includes('--ephemeral'));
    assert.equal(logs1[0].argv[logs1[0].argv.indexOf('-m') + 1], 'gpt-6.2-sol');
    assert.ok(logs1[0].argv.includes('model_reasoning_effort="high"'));

    // 3. Invalid cwd returns isError
    const badCwd = await client.callTool('codex_exec', {
      cwd: 'relative/dir',
      prompt: 'fail',
    });
    assert.equal(badCwd.isError, true);
    assert.match(badCwd.data.error, /absolute path/i);

    // 4. Slow job exceeds wait_sec -> background job_id -> codex_job wait
    const slowStart = await client.callTool('codex_exec', {
      cwd: sandboxDir,
      prompt: '[SCENARIO:slow_exec:400] analyze slow task',
      wait_sec: 0.1,
    });
    assert.equal(slowStart.isError, false);
    assert.equal(slowStart.data.status, 'running');
    assert.ok(slowStart.data.job_id);

    const slowDone = await client.callTool('codex_job', {
      action: 'wait',
      job_id: slowStart.data.job_id,
      wait_sec: 5,
    });
    assert.equal(slowDone.isError, false);
    assert.equal(slowDone.data.status, 'completed');

    // 5. Hanging job -> cancel kills tree & concurrency/write-lock enforcement
    const writeJob1 = await client.callTool('codex_exec', {
      cwd: sandboxDir,
      mode: 'workspace-write',
      prompt: '[SCENARIO:hang_exec] edit 1',
      wait_sec: 0.1,
    });
    assert.equal(writeJob1.data.status, 'running');

    const writeConflict = await client.callTool('codex_exec', {
      cwd: sandboxDir,
      mode: 'workspace-write',
      prompt: '[SCENARIO:fast_exec] edit 2',
      wait_sec: 1,
    });
    assert.equal(writeConflict.isError, true);
    assert.match(writeConflict.data.error, /workspace-write job .* already running/i);

    const cancelled = await client.callTool('codex_job', {
      action: 'cancel',
      job_id: writeJob1.data.job_id,
    });
    assert.equal(cancelled.data.status, 'cancelled');

    // 5b. Junction/symlink targeting the same directory must share the workspace-write lock
    const junctionParent = makeWorktreeDir('cb-int-junc-', false);
    const junctionDir = path.join(junctionParent, 'repo-link');
    fs.symlinkSync(sandboxDir, junctionDir, process.platform === 'win32' ? 'junction' : 'dir');
    try {
      const realWrite = await client.callTool('codex_exec', {
        cwd: sandboxDir,
        mode: 'workspace-write',
        prompt: '[SCENARIO:hang_exec] lock real',
        wait_sec: 0.1,
      });
      assert.equal(realWrite.data.status, 'running');

      const junctionConflict = await client.callTool('codex_exec', {
        cwd: junctionDir,
        mode: 'workspace-write',
        prompt: '[SCENARIO:fast_exec] bypass via junction',
        wait_sec: 0.2,
      });
      assert.equal(junctionConflict.isError, true);
      assert.match(junctionConflict.data.error, /workspace-write job .* already running/i);

      const cancelledReal = await client.callTool('codex_job', {
        action: 'cancel',
        job_id: realWrite.data.job_id,
      });
      assert.equal(cancelledReal.data.status, 'cancelled');
    } finally {
      fs.rmSync(junctionDir, { recursive: true, force: true });
      fs.rmSync(junctionParent, { recursive: true, force: true });
    }

    // 6. Huge output truncation <= 8500 chars
    const huge = await client.callTool('codex_exec', {
      cwd: sandboxDir,
      prompt: '[SCENARIO:huge_output] produce big text',
      max_output_chars: 1500,
    });
    assert.equal(huge.data.status, 'completed');
    assert.equal(huge.data.truncated, true);
    assert.ok(huge.data.output.length <= 1500);

    // 7. Persistent deep session lifecycle -> resume preserves deep profile/model -> list -> delete
    const persisted = await client.callTool('codex_exec', {
      cwd: sandboxDir,
      profile: 'deep',
      prompt: '[SCENARIO:fast_exec] start deep session',
      persist_session: true,
    });
    assert.equal(persisted.data.status, 'completed');
    assert.equal(persisted.data.profile, 'deep');
    assert.equal(persisted.data.model, 'gpt-6.2-astra');
    assert.equal(persisted.data.reasoning_effort, 'high');
    assert.ok(persisted.data.session_id);

    const resumed = await client.callTool('codex_exec', {
      cwd: sandboxDir,
      prompt: '[SCENARIO:fast_exec] continue session',
      session_id: persisted.data.session_id,
    });
    assert.equal(resumed.data.status, 'completed');
    assert.equal(resumed.data.session_id, persisted.data.session_id);
    assert.equal(resumed.data.profile, 'deep');
    assert.equal(resumed.data.model, 'gpt-6.2-astra');
    assert.equal(resumed.data.reasoning_effort, 'high');
    const allLogsBeforePersonal = fs
      .readFileSync(logFile, 'utf8')
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l));
    const resumedArgv = allLogsBeforePersonal.at(-1).argv;
    assert.equal(resumedArgv[resumedArgv.indexOf('-m') + 1], 'gpt-6.2-astra');

    const listed = await client.callTool('codex_session', { action: 'list' });
    assert.equal(listed.data.sessions.length, 1);
    assert.equal(listed.data.sessions[0].profile, 'deep');
    assert.equal(listed.data.sessions[0].model, 'gpt-6.2-astra');

    const untrackDelete = await client.callTool('codex_session', {
      action: 'delete',
      session_id: '99999999-9999-4999-8999-999999999999',
    });
    assert.equal(untrackDelete.isError, true);

    // 7b. String "false" for allow_untracked must be rejected; resuming a personal session must not claim ownership
    const stringBoolDelete = await client.callTool('codex_session', {
      action: 'delete',
      session_id: '99999999-9999-4999-8999-999999999999',
      allow_untracked: 'false',
    });
    assert.equal(stringBoolDelete.isError, true);
    assert.match(stringBoolDelete.data.error, /must be a boolean/i);

    const personalId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const resumedPersonal = await client.callTool('codex_exec', {
      cwd: sandboxDir,
      prompt: '[SCENARIO:fast_exec] follow up on personal session',
      session_id: personalId,
    });
    assert.equal(resumedPersonal.isError, false);
    assert.equal(resumedPersonal.data.session_id, personalId);
    assert.equal(resumedPersonal.data.profile, 'inherited');
    assert.equal(resumedPersonal.data.model, null);
    const allLogsAfterPersonal = fs
      .readFileSync(logFile, 'utf8')
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l));
    assert.ok(!allLogsAfterPersonal.at(-1).argv.includes('-m'));

    const listedAfterPersonal = await client.callTool('codex_session', { action: 'list' });
    assert.equal(
      listedAfterPersonal.data.sessions.some((s) => s.session_id === personalId),
      false
    );

    const deleteResumedPersonal = await client.callTool('codex_session', {
      action: 'delete',
      session_id: personalId,
    });
    assert.equal(deleteResumedPersonal.isError, true);
    assert.match(deleteResumedPersonal.data.error, /not in codex-bridge's tracked ledger/i);

    const deleted = await client.callTool('codex_session', {
      action: 'delete',
      session_id: persisted.data.session_id,
    });
    assert.equal(deleted.isError, false);
    assert.equal(deleted.data.status, 'deleted');

    // 8. codex_review pure --uncommitted & target+prompt fallback with profile metadata
    const rev1 = await client.callTool('codex_review', {
      cwd: sandboxDir,
      uncommitted: true,
    });
    assert.equal(rev1.isError, false);
    assert.equal(rev1.data.status, 'completed');
    assert.equal(rev1.data.profile, 'fast');
    assert.equal(rev1.data.model, 'gpt-6.2-sol');
    assert.equal(rev1.data.reasoning_effort, 'high');
    assert.equal(rev1.data.used_exec_fallback, undefined);

    const rev2 = await client.callTool('codex_review', {
      cwd: sandboxDir,
      uncommitted: true,
      profile: 'deep',
      prompt: '[SCENARIO:fast_exec] check edge cases',
    });
    assert.equal(rev2.isError, false);
    assert.equal(rev2.data.profile, 'deep');
    assert.equal(rev2.data.model, 'gpt-6.2-astra');
    assert.equal(rev2.data.reasoning_effort, 'high');
    assert.equal(rev2.data.used_exec_fallback, true);

    const jobsListed = await client.callTool('codex_job', { action: 'list' });
    assert.equal(jobsListed.isError, false);
    assert.ok(Array.isArray(jobsListed.data.jobs) && jobsListed.data.jobs.length > 0);
    assert.ok('profile' in jobsListed.data.jobs[0]);
    assert.ok('model' in jobsListed.data.jobs[0]);
    assert.ok('reasoning_effort' in jobsListed.data.jobs[0]);

    // 8b. Windows sandbox policy-block stderr surfaces warning even across chunk splits & >4KB tail
    const blocked = await client.callTool('codex_exec', {
      cwd: sandboxDir,
      prompt: '[SCENARIO:policy_blocked] inspect files',
    });
    assert.equal(blocked.isError, false);
    assert.equal(blocked.data.status, 'completed');
    assert.ok(Array.isArray(blocked.data.warnings));
    assert.match(blocked.data.warnings[0], /blocked by policy/i);
    assert.ok(typeof blocked.data.stderr === 'string' && blocked.data.stderr.length > 0);

    // 8c. max_runtime_sec enforcement terminates hanging child and releases workspace-write lock
    const timedOutExec = await client.callTool('codex_exec', {
      cwd: sandboxDir,
      mode: 'workspace-write',
      prompt: '[SCENARIO:hang_exec] exceed max runtime',
      max_runtime_sec: 0.25,
      wait_sec: 5,
    });
    assert.equal(timedOutExec.isError, true);
    assert.equal(timedOutExec.data.status, 'timed_out');
    assert.match(timedOutExec.data.error, /max_runtime_sec/i);

    const afterTimeoutWrite = await client.callTool('codex_exec', {
      cwd: sandboxDir,
      mode: 'workspace-write',
      prompt: '[SCENARIO:fast_exec] lock released after timeout',
      wait_sec: 2,
    });
    assert.equal(afterTimeoutWrite.isError, false);
    assert.equal(afterTimeoutWrite.data.status, 'completed');

    // 8d. v0.3 MCP App tools, codex_config, app_get_usage, and quota guard + auth switch over stdio
    const panelRes = await client.request('tools/call', { name: 'open_codex_panel', arguments: {} });
    assert.equal(Boolean(panelRes.result.structuredContent), true);
    assert.equal(panelRes.result.structuredContent.config.mode, 'peer');

    const cfgSet = await client.callTool('codex_config', {
      action: 'set',
      mode: 'codex-offload',
      include_usage: true,
      force_refresh: true,
    });
    assert.equal(cfgSet.isError, false);
    assert.equal(cfgSet.data.config.mode, 'codex-offload');
    assert.equal(cfgSet.data.usage.five_hour.remaining_percent, 85);

    const appSave = await client.callTool('app_save_config', { mode: 'review-only' });
    assert.equal(appSave.isError, false);
    assert.equal(appSave.data.config.mode, 'review-only');

    const appState = await client.callTool('app_get_state', {});
    assert.equal(appState.isError, false);
    assert.equal(appState.data.config.mode, 'review-only');

    const appUsage = await client.callTool('app_get_usage', { force_refresh: true });
    assert.equal(appUsage.isError, false);
    assert.equal(appUsage.data.ok, true);
    assert.equal(appUsage.data.usage.weekly.remaining_percent, 75);

    const appJobs = await client.callTool('app_manage_job', { action: 'list' });
    assert.equal(appJobs.isError, false);
    assert.ok(Array.isArray(appJobs.data.jobs));

    const appSessions = await client.callTool('app_manage_session', { action: 'list' });
    assert.equal(appSessions.isError, false);
    assert.ok(Array.isArray(appSessions.data.sessions));

    const cfgReset = await client.callTool('codex_config', { action: 'reset' });
    assert.equal(cfgReset.isError, false);
    assert.equal(cfgReset.data.config.mode, 'peer');

    const quotaFail = await client.callTool('codex_exec', {
      cwd: sandboxDir,
      prompt: '[SCENARIO:quota_limit] trigger limit',
    });
    assert.equal(quotaFail.isError, true);
    assert.equal(quotaFail.data.quota_limited, true);

    const guardBlocked = await client.callTool('codex_exec', {
      cwd: sandboxDir,
      prompt: '[SCENARIO:fast_exec] should be blocked by guard',
    });
    assert.equal(guardBlocked.isError, true);
    assert.equal(guardBlocked.data.quota_guard_blocked, true);

    // Switch auth.json -> Pre-flight Quota Guard clears automatically
    fs.writeFileSync(path.join(codexHomeDir, 'auth.json'), makeJwt('int2@example.com', 'acct-int-2'), 'utf8');
    const afterSwitch = await client.callTool('codex_exec', {
      cwd: sandboxDir,
      prompt: '[SCENARIO:fast_exec] works after switch',
    });
    assert.equal(afterSwitch.isError, false);
    assert.equal(afterSwitch.data.status, 'completed');

    // 8e. v0.4 workflow config + read-only codex_account + app_account_* vault lifecycle
    const wfSet = await client.callTool('codex_config', {
      action: 'set',
      mode: 'peer',
      workflow: { design: 'agy_plus_astra', code: 'split_sol', verify: 'tests_plus_review_deep' },
    });
    assert.equal(wfSet.isError, false);
    assert.match(wfSet.data.workflow_line, /AGY\+Sol\(fast\) split/);

    const acctReadOnly = await client.callTool('codex_account', { action: 'status' });
    assert.equal(acctReadOnly.isError, false);
    assert.equal(acctReadOnly.data.initialized, false);

    const acctInvalidAction = await client.callTool('codex_account', { action: 'switch' });
    assert.equal(acctInvalidAction.isError, true);

    const initVaultRes = await client.callTool('app_account_init', { slot_name: 'acc1' });
    assert.equal(initVaultRes.isError, false);
    assert.equal(initVaultRes.data.accounts.active_slot, 'acc1');

    fs.writeFileSync(path.join(authVaultDir, 'auth.acc2.json'), makeJwt('int3@example.com', 'acct-int-3'), 'utf8');
    const dryRes = await client.callTool('app_account_dry_run', { target_slot: 'acc2' });
    assert.equal(dryRes.isError, false);
    assert.equal(typeof dryRes.data.generation, 'string');

    const unconfirmedSwitch = await client.callTool('app_account_switch', {
      target_slot: 'acc2',
      expected_generation: dryRes.data.generation,
      confirmed: false,
    });
    assert.equal(unconfirmedSwitch.isError, true);
    assert.match(unconfirmedSwitch.data.error, /explicit ui confirmation/i);

    if (dryRes.data.can_switch) {
      const switchedRes = await client.callTool('app_account_switch', {
        target_slot: 'acc2',
        expected_generation: dryRes.data.generation,
        confirmed: true,
      });
      assert.equal(switchedRes.isError, false);
      assert.equal(switchedRes.data.to_slot, 'acc2');
      assert.equal(switchedRes.data.vault.active_slot, 'acc2');

      const recoverClean = await client.callTool('app_account_recover', {});
      assert.equal(recoverClean.isError, false);
      assert.equal(recoverClean.data.recovered, 'clean');
    }

    // 8f. v0.4.2 update status & unconfirmed apply guard
    const stateCheck = await client.callTool('app_get_state', {});
    assert.equal(stateCheck.isError, false);
    assert.equal(stateCheck.data.update.running_version, '0.4.2');

    const unconfirmedUpdate = await client.callTool('app_apply_update', { confirmed: false });
    assert.equal(unconfirmedUpdate.isError, true);
    assert.match(unconfirmedUpdate.data.error, /explicit confirmation/i);

    // 9. Verify no leaked temp output files
    const tmpFilesAfter = fs
      .readdirSync(os.tmpdir())
      .filter((f) => f.startsWith('codex-bridge-') && !tmpFilesBefore.has(f));
    assert.deepEqual(tmpFilesAfter, []);
  } finally {
    await client.close();
    fs.rmSync(sandboxDir, { recursive: true, force: true });
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

function makeIntTarRecord(rawPath, contentBuf = Buffer.alloc(0)) {
  const header = Buffer.alloc(512, 0);
  const nameBytes = Buffer.from(rawPath, 'utf8');
  if (nameBytes.length <= 100) {
    nameBytes.copy(header, 0);
  } else {
    const slash = rawPath.lastIndexOf('/');
    Buffer.from(rawPath.slice(slash + 1), 'utf8').subarray(0, 100).copy(header, 0);
    Buffer.from(rawPath.slice(0, slash), 'utf8').subarray(0, 155).copy(header, 345);
  }
  Buffer.from('0000644\0', 'ascii').copy(header, 100);
  Buffer.from('0000000\0', 'ascii').copy(header, 108);
  Buffer.from('0000000\0', 'ascii').copy(header, 116);
  Buffer.from(contentBuf.length.toString(8).padStart(11, '0') + '\0', 'ascii').copy(header, 124);
  Buffer.from('00000000000\0', 'ascii').copy(header, 136);
  Buffer.from('        ', 'ascii').copy(header, 148);
  header[156] = 48;
  Buffer.from('ustar\0', 'ascii').copy(header, 257);
  Buffer.from('00', 'ascii').copy(header, 263);
  let sum = 0;
  for (let i = 0; i < 512; i += 1) sum += header[i];
  Buffer.from(sum.toString(8).padStart(6, '0') + '\0 ', 'ascii').copy(header, 148);
  const rem = contentBuf.length % 512;
  return Buffer.concat([header, contentBuf, rem === 0 ? Buffer.alloc(0) : Buffer.alloc(512 - rem, 0)]);
}

function buildRuntimeTarGzFromDir(sourceCopyDir, prefix) {
  const blocks = [];
  function walk(dir, rel) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const nextRel = rel ? `${rel}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, nextRel);
      } else {
        blocks.push(makeIntTarRecord(`${prefix}/${nextRel}`, fs.readFileSync(full)));
      }
    }
  }
  walk(sourceCopyDir, '');
  blocks.push(Buffer.alloc(1024, 0));
  return zlib.gzipSync(Buffer.concat(blocks));
}

test('MCP integration: end-to-end app_check_update -> app_apply_update against loopback server', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-int-upd-'));
  let server = null;
  let client = null;
  try {
    const installedDir = path.join(tmpDir, 'installed-plugin');
    const stagedNextDir = path.join(tmpDir, 'staged-next');
    const workDir = path.join(tmpDir, 'work');
    const stateDir = path.join(tmpDir, 'state');

    copyRuntimeFiles(PLUGIN_ROOT, installedDir);
    copyRuntimeFiles(PLUGIN_ROOT, stagedNextDir);

    // Seed installed target as v0.4.0 and remote package as v0.4.3
    const oldManifest = JSON.parse(fs.readFileSync(path.join(installedDir, 'plugin.json'), 'utf8'));
    oldManifest.version = '0.4.0';
    fs.writeFileSync(path.join(installedDir, 'plugin.json'), JSON.stringify(oldManifest, null, 2), 'utf8');

    const newManifest = JSON.parse(fs.readFileSync(path.join(stagedNextDir, 'plugin.json'), 'utf8'));
    newManifest.version = '0.4.3';
    fs.writeFileSync(path.join(stagedNextDir, 'plugin.json'), JSON.stringify(newManifest, null, 2), 'utf8');

    const tarballGz = buildRuntimeTarGzFromDir(stagedNextDir, 'agy-plugins-main/plugins/codex-bridge');

    server = http.createServer((req, res) => {
      if (req.url === '/plugin.json') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ name: 'codex-bridge', version: '0.4.3' }));
        return;
      }
      if (req.url === '/tarball.tar.gz') {
        res.writeHead(200, { 'content-type': 'application/gzip' });
        res.end(tarballGz);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    client = new McpClient({
      CODEX_BRIDGE_TEST_MODE: '1',
      CODEX_BRIDGE_CONFIG_PATH: path.join(stateDir, 'config.json'),
      CODEX_BRIDGE_STATE_PATH: path.join(stateDir, 'runtime-state.json'),
      CODEX_BRIDGE_SESSION_STORE: path.join(stateDir, 'sessions.json'),
      CODEX_BRIDGE_AUTH_VAULT: path.join(stateDir, 'vault'),
      CODEX_HOME: path.join(stateDir, 'codex-home'),
      CODEX_BRIDGE_UPDATE_TARGET: installedDir,
      CODEX_BRIDGE_UPDATE_WORK_DIR: workDir,
      CODEX_BRIDGE_UPDATE_MANIFEST_URL: `${baseUrl}/plugin.json`,
      CODEX_BRIDGE_UPDATE_TARBALL_URL: `${baseUrl}/tarball.tar.gz`,
    });

    await client.request('initialize', { protocolVersion: '2025-11-25' });
    const chk = await client.callTool('app_check_update', { force_refresh: true });
    assert.equal(chk.isError, false);
    assert.equal(chk.data.ok, true);
    assert.equal(chk.data.disk_version, '0.4.0');
    assert.equal(chk.data.latest_version, '0.4.3');
    assert.equal(chk.data.update_available, true);

    const appRes = await client.callTool('app_apply_update', {
      confirmed: true,
      expected_version: '0.4.3',
    });
    assert.equal(appRes.isError, false);
    assert.equal(appRes.data.ok, true);
    assert.equal(appRes.data.previous_version, '0.4.0');
    assert.equal(appRes.data.updated_version, '0.4.3');
    assert.equal(appRes.data.restart_required, true);
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(installedDir, 'plugin.json'), 'utf8')).version,
      '0.4.3'
    );
  } finally {
    if (client) await client.close();
    if (server) await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
