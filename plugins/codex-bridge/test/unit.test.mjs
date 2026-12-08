import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import {
  buildCodexExecArgs,
  buildCodexReviewInvocation,
  findWindowsDescendants,
  isTaskkillRootNotFoundError,
  killProcessTree,
  parseJsonlLine,
  resolveFallbackWorktreePath,
  startCodexRun,
} from '../src/codex-runner.mjs';
import {
  DEFAULT_DEEP_EFFORT,
  DEFAULT_DEEP_MODEL,
  DEFAULT_FAST_EFFORT,
  DEFAULT_FAST_MODEL,
  getAuthFingerprint,
  getProfileConfig,
  resolveCodexBinary,
  resolveGitBinary,
  resolvePowershellBinary,
  resolveTaskkillBinary,
} from '../src/config.mjs';
import {
  classifyCodexArgv,
  dryRunSwitch,
  getVaultStatus,
  initVault,
  recoverVault,
  scanCodexBlockers,
  switchAccount,
} from '../src/account-vault.mjs';
import {
  invalidateUsageCache,
  normalizeUsageSnapshot,
  readCodexUsage,
} from '../src/codex-usage.mjs';
import {
  composeCustomTargetReviewPrompt,
  composeExecPrompt,
  truncateOutput,
} from '../src/handoff.mjs';
import { JobManager, detectPolicyBlockWarning, detectQuotaLimitWarning } from '../src/job-manager.mjs';
import {
  MODE_DEFAULT_WORKFLOWS,
  PEER_FLOW_PRESETS,
  formatWorkflowLine,
  loadOrchestratorConfig,
  readCodexCatalog,
  readTopLevelCodexConfigToml,
  resetOrchestratorConfig,
  saveOrchestratorConfig,
} from '../src/orchestrator-config.mjs';
import {
  evaluateQuotaGuard,
  readRuntimeState,
  syncAuthFingerprint,
  writeRuntimeState,
} from '../src/runtime-state.mjs';
import {
  applyUpdate,
  checkForUpdates,
  compareSemver,
  extractPluginFromTarGz,
  getUpdateStatus,
  inspectUpdateTarget,
  resetUpdateCache,
  validateStagedPlugin,
} from '../src/self-updater.mjs';
import { SessionStore } from '../src/session-store.mjs';
import { validateCwd, validateExecInput, validateReviewInput } from '../src/validation.mjs';
import { cmdUninstall, copyRuntimeFiles, isBlockingFinding, validateInstallTarget } from '../scripts/install.mjs';
import { runSyncHook } from '../hooks/sync-config.mjs';

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FAKE_CODEX_PATH = path.join(PLUGIN_ROOT, 'test', 'fixtures', 'fake-codex.mjs');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function initGitRepo(dir, withCommit = false) {
  execFileSync('git', ['init'], { cwd: dir, windowsHide: true, stdio: 'ignore' });
  if (withCommit) {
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
    fs.writeFileSync(path.join(dir, 'README.md'), 'init\n', 'utf8');
    execFileSync('git', ['add', 'README.md'], { cwd: dir, windowsHide: true, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], {
      cwd: dir,
      windowsHide: true,
      stdio: 'ignore',
    });
  }
}

test('resolveCodexBinary respects CODEX_BRIDGE_BIN and prefix args', () => {
  const res = resolveCodexBinary({
    CODEX_BRIDGE_BIN: process.execPath,
    CODEX_BRIDGE_BIN_ARGS_PREFIX: JSON.stringify(['--version']),
  });
  assert.equal(res.binPath, path.resolve(process.execPath));
  assert.deepEqual(res.prefixArgs, ['--version']);
  assert.equal(res.source, 'env');

  assert.throws(
    () => resolveCodexBinary({ CODEX_BRIDGE_BIN: path.join(os.tmpdir(), 'definitely-missing-codex.exe') }),
    /missing file/i
  );
});

test('validateCwd rejects missing, relative, and file paths', () => {
  assert.throws(() => validateCwd(''), /Missing required "cwd"/);
  assert.throws(() => validateCwd('relative/path'), /absolute path/i);
  const tmpFile = path.join(os.tmpdir(), `codex-bridge-not-dir-${Date.now()}.txt`);
  fs.writeFileSync(tmpFile, 'x', 'utf8');
  try {
    assert.throws(() => validateCwd(tmpFile), /not a directory/i);
  } finally {
    fs.rmSync(tmpFile, { force: true });
  }
});

test('validateExecInput enforces mode safety, worktree git HEAD, and flexible efforts', () => {
  const nonGitDir = makeTempDir('cb-nongit-');
  const unbornGitDir = makeTempDir('cb-unborn-');
  const committedGitDir = makeTempDir('cb-git-');
  try {
    initGitRepo(unbornGitDir, false);
    initGitRepo(committedGitDir, true);

    assert.throws(
      () => validateExecInput({ cwd: nonGitDir, prompt: 'test', mode: 'danger-full-access' }),
      /danger-full-access is disabled/i
    );
    assert.throws(
      () => validateExecInput({ cwd: nonGitDir, prompt: 'test', mode: 'worktree' }),
      /inside a Git repository/i
    );
    assert.throws(
      () => validateExecInput({ cwd: unbornGitDir, prompt: 'test', mode: 'worktree' }),
      /at least one Git commit/i
    );

    const wtSpec = validateExecInput({ cwd: committedGitDir, prompt: 'refactor', mode: 'worktree' });
    assert.equal(wtSpec.mode, 'worktree');
    assert.equal(wtSpec.skipGitRepoCheck, false);

    const nonGitSpec = validateExecInput({ cwd: nonGitDir, prompt: 'analyze' }, {});
    assert.equal(nonGitSpec.mode, 'read-only');
    assert.equal(nonGitSpec.persist_session, false);
    assert.equal(nonGitSpec.skipGitRepoCheck, true);
    assert.equal(nonGitSpec.profile, 'fast');
    assert.equal(nonGitSpec.model, DEFAULT_FAST_MODEL);
    assert.equal(nonGitSpec.reasoning_effort, DEFAULT_FAST_EFFORT);

    for (const effort of ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']) {
      const spec = validateExecInput({
        cwd: nonGitDir,
        prompt: 'check',
        reasoning_effort: effort,
      });
      assert.equal(spec.reasoning_effort, effort);
    }

    const resumeSpec = validateExecInput({
      cwd: committedGitDir,
      prompt: 'continue',
      session_id: '11111111-2222-4333-8444-555555555555',
    });
    assert.equal(resumeSpec.isResume, true);
    assert.equal(resumeSpec.persist_session, true);
  } finally {
    fs.rmSync(nonGitDir, { recursive: true, force: true });
    fs.rmSync(unbornGitDir, { recursive: true, force: true });
    fs.rmSync(committedGitDir, { recursive: true, force: true });
  }
});

test('buildCodexExecArgs & buildCodexReviewInvocation produce valid clap flag order', () => {
  const gitDir = makeTempDir('cb-args-');
  try {
    initGitRepo(gitDir, true);

    const canonicalGitDir = fs.realpathSync.native(gitDir);
    const ephemeralSpec = validateExecInput({ cwd: gitDir, prompt: 'inspect' }, {});
    const ephemeralArgs = buildCodexExecArgs(ephemeralSpec, 'C:\\tmp\\out.txt');
    assert.deepEqual(ephemeralArgs.slice(0, 6), ['exec', '-C', canonicalGitDir, '-s', 'read-only', '--ephemeral']);
    assert.equal(ephemeralArgs.at(-1), '-');
    assert.ok(ephemeralArgs.includes('-m'));
    assert.equal(ephemeralArgs[ephemeralArgs.indexOf('-m') + 1], DEFAULT_FAST_MODEL);
    assert.ok(ephemeralArgs.includes(`model_reasoning_effort="${DEFAULT_FAST_EFFORT}"`));

    const resumeSpec = validateExecInput({
      cwd: gitDir,
      prompt: 'next step',
      mode: 'worktree',
      session_id: '11111111-2222-4333-8444-555555555555',
      reasoning_effort: 'ultra',
    });
    const resumeArgs = buildCodexExecArgs(resumeSpec, 'C:\\tmp\\out.txt');
    assert.equal(resumeArgs[0], 'exec');
    assert.equal(resumeArgs[5], 'resume');
    assert.ok(resumeArgs.includes('--worktree'));
    assert.ok(!resumeArgs.includes('--ephemeral'));
    assert.ok(resumeArgs.includes('model_reasoning_effort="ultra"'));
    assert.equal(resumeArgs.at(-2), '11111111-2222-4333-8444-555555555555');
    assert.equal(resumeArgs.at(-1), '-');

    const pureReviewSpec = validateReviewInput({ cwd: gitDir });
    const pureReview = buildCodexReviewInvocation(pureReviewSpec, 'C:\\tmp\\rev.txt');
    assert.equal(pureReview.usedExecFallback, false);
    assert.deepEqual(pureReview.args.slice(0, 8), [
      'exec',
      '-C',
      canonicalGitDir,
      '-s',
      'read-only',
      'review',
      '--ephemeral',
      '--uncommitted',
    ]);
    assert.ok(!pureReview.args.includes('-'));

    const customTargetReviewSpec = validateReviewInput({
      cwd: gitDir,
      uncommitted: true,
      prompt: 'Focus on security',
    });
    const fallbackReview = buildCodexReviewInvocation(customTargetReviewSpec, 'C:\\tmp\\rev2.txt');
    assert.equal(fallbackReview.usedExecFallback, true);
    assert.ok(!fallbackReview.args.includes('review'));
    assert.match(fallbackReview.stdinPrompt, /Focus on security/);
  } finally {
    fs.rmSync(gitDir, { recursive: true, force: true });
  }
});

test('composeExecPrompt & truncateOutput obey budget', () => {
  const prompt = composeExecPrompt({
    prompt: 'Fix bug',
    focus_files: ['src/app.mjs:10-40'],
    context: 'Fails on null input',
    constraints: 'Run unit tests',
    mode: 'workspace-write',
    max_output_chars: 8500,
  });
  assert.match(prompt, /# Task\nFix bug/);
  assert.match(prompt, /src\/app\.mjs:10-40/);
  assert.match(prompt, /List modified files/);
  assert.match(prompt, /concise technical English/i);

  const longText = 'A'.repeat(15000);
  const res = truncateOutput(longText, 8500);
  assert.equal(res.truncated, true);
  assert.equal(res.originalChars, 15000);
  assert.ok(res.text.length <= 8500);
  assert.match(res.text, /truncated \d+ chars/);
});

test('parseJsonlLine extracts session_id, usage, and agent_message', () => {
  const state = {
    events_count: 0,
    last_event: null,
    last_activity_at: null,
    session_id: null,
    worktree_path: null,
    usage: null,
    last_agent_message: '',
  };
  parseJsonlLine('{"type":"thread.started","thread_id":"abc-123"}', state);
  parseJsonlLine(
    '{"type":"item.completed","item":{"type":"agent_message","text":"Done!"}}',
    state
  );
  parseJsonlLine('{"type":"turn.completed","usage":{"input_tokens":10,"output_tokens":5}}', state);
  assert.equal(state.session_id, 'abc-123');
  assert.equal(state.last_agent_message, 'Done!');
  assert.deepEqual(state.usage, { input_tokens: 10, output_tokens: 5 });
  assert.equal(state.events_count, 3);
});

test('SessionStore protects personal sessions unless allow_untracked=true', async () => {
  const tmpDir = makeTempDir('cb-store-');
  const ledgerPath = path.join(tmpDir, 'sessions.json');
  const logFile = path.join(tmpDir, 'codex.log');
  const fakeCodexPath = FAKE_CODEX_PATH;
  const env = {
    ...process.env,
    CODEX_BRIDGE_BIN: process.execPath,
    CODEX_BRIDGE_BIN_ARGS_PREFIX: JSON.stringify([fakeCodexPath]),
    FAKE_CODEX_LOG_FILE: logFile,
  };
  try {
    const store = new SessionStore(ledgerPath);
    const trackedId = '11111111-2222-4333-8444-555555555555';
    const personalId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

    store.recordSession({ session_id: trackedId, cwd: tmpDir, mode: 'read-only', summary: 'hi' });
    assert.equal(store.listSessions().length, 1);

    await assert.rejects(
      () => store.deleteSession({ session_id: personalId, allow_untracked: false, env }),
      /not in codex-bridge's tracked ledger/
    );

    const archived = await store.archiveSession({ session_id: trackedId, env });
    assert.equal(archived.status, 'archived');

    const deleted = await store.deleteSession({ session_id: trackedId, env });
    assert.equal(deleted.status, 'deleted');
    assert.equal(store.listSessions().length, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('resolveGitBinary ignores relative/root-relative PATH entries and resolveTaskkillBinary fails closed', () => {
  const tmpDir = makeTempDir('cb-gitbin-');
  const exeName = process.platform === 'win32' ? 'git.exe' : 'git';
  const fakeGit = path.join(tmpDir, exeName);
  fs.writeFileSync(fakeGit, 'stub', 'utf8');
  try {
    const overridden = resolveGitBinary({ CODEX_BRIDGE_GIT_BIN: fakeGit });
    assert.equal(overridden, path.resolve(fakeGit));

    const fromPath = resolveGitBinary(
      { PATH: `.${path.delimiter}${tmpDir}` },
      { platform: process.platform }
    );
    assert.equal(fromPath, path.join(tmpDir, exeName));

    const rejectedWinPaths = resolveGitBinary(
      {
        PATH: `.${path.win32.delimiter}\\tools${path.win32.delimiter}C:relative`,
        ProgramFiles: 'relative\\pf',
        'ProgramFiles(x86)': '\\root-rel',
        LOCALAPPDATA: 'relative\\local',
      },
      {
        platform: 'win32',
        homedir: () => 'relative\\home',
        existsSync: (p) => /^(\\|C:relative|relative)/i.test(p),
        statSync: () => ({ isFile: () => true }),
      }
    );
    assert.equal(rejectedWinPaths, null);

    assert.throws(
      () => resolveGitBinary({ CODEX_BRIDGE_GIT_BIN: 'relative\\git.exe' }),
      /fully qualified path/i
    );

    const missingRootTaskkill = resolveTaskkillBinary(
      {},
      { platform: 'win32', existsSync: () => true, statSync: () => ({ isFile: () => true }) }
    );
    assert.equal(missingRootTaskkill, null);

    const missingTaskkill = resolveTaskkillBinary(
      { SystemRoot: 'C:\\Windows' },
      {
        platform: 'win32',
        existsSync: () => false,
        statSync: () => ({ isFile: () => false }),
      }
    );
    assert.equal(missingTaskkill, null);

    if (process.platform === 'win32') {
      const taskkillPath = resolveTaskkillBinary();
      assert.ok(path.isAbsolute(taskkillPath));
      assert.match(taskkillPath, /taskkill\.exe$/i);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('validateCwd canonicalizes both cwd and lockKey across junction/symlink', () => {
  const tmpDir = makeTempDir('cb-junction-');
  const realDir = path.join(tmpDir, 'real-repo');
  const linkDir = path.join(tmpDir, 'link-repo');
  fs.mkdirSync(realDir);
  fs.symlinkSync(realDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir');
  try {
    const realInfo = validateCwd(realDir);
    const linkInfo = validateCwd(linkDir);
    assert.equal(realInfo.lockKey, linkInfo.lockKey);
    assert.equal(realInfo.cwd, linkInfo.cwd);
    assert.equal(linkInfo.cwd, fs.realpathSync.native(realDir));
  } finally {
    fs.rmSync(linkDir, { recursive: true, force: true });
    fs.rmSync(realDir, { recursive: true, force: true });
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('killProcessTree fails closed without root-only SIGKILL fallback on Windows', async () => {
  let sigkillCalled = false;
  const denied = await killProcessTree(42424, {
    platform: 'win32',
    taskkillBin: 'C:\\Windows\\System32\\taskkill.exe',
    execFileFn: (_bin, _args, _opts, cb) => {
      const err = new Error('Access is denied.');
      err.killed = true;
      cb(err, '', 'ERROR: Access is denied.');
    },
    killFn: (_pid, sig) => {
      if (sig === 'SIGKILL') sigkillCalled = true;
      return true;
    },
  });
  assert.equal(denied.ok, false);
  assert.equal(denied.timedOut, true);
  assert.equal(sigkillCalled, false);
  assert.match(denied.error, /Access is denied/);

  const missingKiller = await killProcessTree(42426, {
    platform: 'win32',
    taskkillBin: null,
  });
  assert.equal(missingKiller.ok, false);
  assert.match(missingKiller.error, /taskkill\.exe not found/i);

  const liveRootNotFound = await killProcessTree(42427, {
    platform: 'win32',
    taskkillBin: 'C:\\Windows\\System32\\taskkill.exe',
    execFileFn: (_bin, _args, _opts, cb) => {
      cb(new Error('not found'), '', 'ERROR: Child process not found.');
    },
    killFn: () => true,
  });
  assert.equal(liveRootNotFound.ok, false);

  const alreadyExited = await killProcessTree(42425, {
    platform: 'win32',
    taskkillBin: 'C:\\Windows\\System32\\taskkill.exe',
    execFileFn: (_bin, _args, _opts, cb) => {
      cb(new Error('not found'), '', 'ERROR: The process "42425" not found.');
    },
    killFn: () => {
      const err = new Error('ESRCH');
      err.code = 'ESRCH';
      throw err;
    },
  });
  assert.equal(alreadyExited.ok, true);
  assert.equal(alreadyExited.method, 'taskkill-already-exited');
});

test('JobManager.cancelJob races cancel() against donePromise/graceMs and resets cancelReason on cancel_failed', async () => {
  const workDir = makeTempDir('cb-lock-cancel-');
  const fakeCodexPath = FAKE_CODEX_PATH;
  let releaseDone1;
  let releaseDone2;
  let releaseDone4;
  let callCount = 0;

  try {
    const manager = new JobManager({
      sessionStore: { recordSession: () => {} },
      env: {
        ...process.env,
        CODEX_BRIDGE_TEST_MODE: '1',
        CODEX_BRIDGE_BIN: process.execPath,
        CODEX_BRIDGE_BIN_ARGS_PREFIX: JSON.stringify([fakeCodexPath]),
      },
      cancelGraceMs: 50,
      startRun: () => {
        callCount += 1;
        if (callCount === 1) {
          const donePromise = new Promise((resolve) => {
            releaseDone1 = resolve;
          });
          return {
            pid: 999999,
            getProgress: () => ({ events_count: 1, last_event: 'turn.started' }),
            cancel: async () => ({ ok: false, method: 'taskkill', error: 'Access denied' }),
            donePromise,
          };
        }
        if (callCount === 2) {
          const donePromise = new Promise((resolve) => {
            releaseDone2 = resolve;
          });
          return {
            pid: 999998,
            getProgress: () => ({ events_count: 1, last_event: 'turn.started' }),
            // Resolves within graceMs after donePromise settles
            cancel: () => new Promise((resolve) => setTimeout(() => resolve({ ok: true }), 25)),
            donePromise,
          };
        }
        if (callCount === 3 || callCount >= 5) {
          return {
            pid: 1000000,
            getProgress: () => ({ events_count: 1, last_event: 'turn.completed' }),
            cancel: async () => ({ ok: true, method: 'noop' }),
            donePromise: Promise.resolve({
              exitCode: 0,
              signal: null,
              spawnError: null,
              output: 'third job ok',
              stderr: '',
              policyBlocked: false,
              session_id: null,
              usage: null,
              worktree: null,
              usedExecFallback: false,
            }),
          };
        }
        const donePromise4 = new Promise((resolve) => {
          releaseDone4 = resolve;
        });
        return {
          pid: 1000001,
          getProgress: () => ({ events_count: 1, last_event: 'turn.started' }),
          // Permanently hanging cancel() must fail closed with cancel_failed and keep lock held
          cancel: () => new Promise(() => {}),
          donePromise: donePromise4,
        };
      },
    });

    const spec1 = validateExecInput({
      cwd: workDir,
      mode: 'workspace-write',
      prompt: 'job 1',
      wait_sec: 0.05,
    });
    const started1 = await manager.startAndWait(spec1);
    assert.equal(started1.status, 'running');

    const cancelRes1 = await manager.cancelJob(started1.job_id);
    assert.equal(cancelRes1.status, 'cancel_failed');
    assert.match(cancelRes1.error, /Access denied/);

    // Lock must STILL be held because the OS process has not exited yet.
    const spec2 = validateExecInput({
      cwd: workDir,
      mode: 'workspace-write',
      prompt: 'job 2',
      wait_sec: 0.05,
    });
    await assert.rejects(() => manager.startAndWait(spec2), /already running/i);

    // Once job 1 exits naturally with code 0 after cancel_failed, it must report 'completed', not 'cancelled'.
    releaseDone1({
      exitCode: 0,
      signal: null,
      spawnError: null,
      output: 'natural finish',
      stderr: '',
      policyBlocked: false,
      session_id: null,
      usage: null,
      worktree: null,
      usedExecFallback: false,
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(manager.getJobStatus(started1.job_id).status, 'completed');

    // Job 2: cancel() completes within graceMs after donePromise resolves before graceMs.
    const started2 = await manager.startAndWait(spec2);
    assert.equal(started2.status, 'running');
    setTimeout(() => {
      releaseDone2({
        exitCode: 1,
        signal: 'SIGTERM',
        spawnError: null,
        output: '',
        stderr: '',
        policyBlocked: false,
        session_id: null,
        usage: null,
        worktree: null,
        usedExecFallback: false,
      });
    }, 15);
    const t0 = Date.now();
    const cancelRes2 = await manager.cancelJob(started2.job_id);
    assert.equal(cancelRes2.status, 'cancelled');
    assert.ok(Date.now() - t0 < 200);

    const thirdRes = await manager.startAndWait(spec2);
    assert.equal(thirdRes.status, 'completed');
    assert.equal(thirdRes.output, 'third job ok');

    // Job 4: permanently hanging cancel() fails closed with cancel_failed and keeps write lock held.
    const spec4 = validateExecInput(
      { cwd: workDir, mode: 'workspace-write', prompt: 'job 4', wait_sec: 0.05 },
      { ...process.env, CODEX_BRIDGE_TEST_MODE: '1' }
    );
    const started4 = await manager.startAndWait(spec4);
    assert.equal(started4.status, 'running');
    const cancelRes4 = await manager.cancelJob(started4.job_id);
    assert.equal(cancelRes4.status, 'cancel_failed');
    await assert.rejects(() => manager.startAndWait(spec4), /already running/i);
    releaseDone4({
      exitCode: 1,
      signal: 'SIGTERM',
      spawnError: null,
      output: '',
      stderr: '',
      policyBlocked: false,
      session_id: null,
      usage: null,
      worktree: null,
      usedExecFallback: false,
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(manager.getJobStatus(started4.job_id).status, 'failed');
    const recoveredRes = await manager.startAndWait(spec4);
    assert.equal(recoveredRes.status, 'completed');
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('detectPolicyBlockWarning detects Windows blocked-by-policy stderr or streaming flag', () => {
  assert.match(
    detectPolicyBlockWarning('ERROR: CreateProcess rejected: blocked by policy'),
    /sandbox = "unelevated"/
  );
  assert.match(detectPolicyBlockWarning('truncated tail without marker', true), /sandbox = "unelevated"/);
  assert.equal(detectPolicyBlockWarning('all good', false), null);
});

test('validateInstallTarget & copyRuntimeFiles guard against unrelated directories and source overlap', () => {
  const srcRoot = PLUGIN_ROOT;
  const tmpDir = makeTempDir('cb-install-');
  try {
    const parentTarget = path.join(tmpDir, 'plugins');
    const siblingDir = path.join(parentTarget, 'agy-fast');
    fs.mkdirSync(siblingDir, { recursive: true });
    fs.writeFileSync(path.join(siblingDir, 'keep.txt'), 'safe', 'utf8');

    assert.throws(
      () => copyRuntimeFiles(srcRoot, parentTarget),
      /non-empty directory .* missing plugin\.json/i
    );
    assert.equal(fs.readFileSync(path.join(siblingDir, 'keep.txt'), 'utf8'), 'safe');

    const otherPluginDir = path.join(tmpDir, 'other-plugin');
    fs.mkdirSync(otherPluginDir, { recursive: true });
    fs.writeFileSync(
      path.join(otherPluginDir, 'plugin.json'),
      JSON.stringify({ name: 'other-plugin' }),
      'utf8'
    );
    assert.throws(
      () => validateInstallTarget(srcRoot, otherPluginDir),
      /not "codex-bridge"/i
    );

    const secondCheckoutDir = path.join(tmpDir, 'second-checkout');
    fs.mkdirSync(path.join(secondCheckoutDir, 'scripts'), { recursive: true });
    fs.mkdirSync(path.join(secondCheckoutDir, 'test'), { recursive: true });
    fs.writeFileSync(
      path.join(secondCheckoutDir, 'plugin.json'),
      JSON.stringify({ name: 'codex-bridge' }),
      'utf8'
    );
    fs.writeFileSync(path.join(secondCheckoutDir, 'test', 'wip.mjs'), 'keep', 'utf8');
    assert.throws(
      () => copyRuntimeFiles(srcRoot, secondCheckoutDir),
      /source checkout/i
    );
    assert.throws(
      () => cmdUninstall(secondCheckoutDir),
      /source checkout/i
    );
    assert.equal(fs.readFileSync(path.join(secondCheckoutDir, 'test', 'wip.mjs'), 'utf8'), 'keep');

    assert.throws(() => validateInstallTarget(srcRoot, srcRoot), /overlaps source/i);
    assert.throws(
      () => validateInstallTarget(srcRoot, path.join(srcRoot, 'src')),
      /overlaps source/i
    );
    assert.throws(
      () => validateInstallTarget(srcRoot, path.join(srcRoot, '..backup')),
      /overlaps source/i
    );

    const freshTarget = path.join(tmpDir, 'fresh-codex-bridge');
    copyRuntimeFiles(srcRoot, freshTarget);
    assert.ok(fs.existsSync(path.join(freshTarget, 'plugin.json')));
    assert.ok(fs.existsSync(path.join(freshTarget, 'hooks.json')));
    assert.ok(fs.existsSync(path.join(freshTarget, 'hooks', 'sync-config.mjs')));
    assert.ok(fs.existsSync(path.join(freshTarget, 'ui', 'dist', 'panel.html')));
    assert.equal(fs.existsSync(path.join(freshTarget, 'ui', 'src')), false);
    assert.equal(fs.existsSync(path.join(freshTarget, 'node_modules')), false);
    assert.ok(fs.existsSync(path.join(freshTarget, 'assets', 'logo.png')));
    assert.ok(fs.existsSync(path.join(freshTarget, 'skills', 'codex-offload', 'SKILL.md')));
    assert.ok(fs.existsSync(path.join(freshTarget, 'skills', 'codex-off', 'SKILL.md')));
    assert.ok(fs.existsSync(path.join(freshTarget, 'skills', 'codex-deep', 'SKILL.md')));
    assert.ok(fs.existsSync(path.join(freshTarget, 'skills', 'codex-mode', 'SKILL.md')));
    assert.ok(fs.existsSync(path.join(freshTarget, 'skills', 'codex-account', 'SKILL.md')));
    assert.equal(isBlockingFinding({ severity: 'note', message: 'optional hint' }), false);
    assert.equal(isBlockingFinding({ severity: 'info', message: 'informational' }), false);
    assert.equal(isBlockingFinding({ severity: 'warning', message: 'warn' }), true);
    assert.equal(isBlockingFinding({ severity: 'error', message: 'err' }), true);
    assert.equal(isBlockingFinding('raw cli error'), true);

    // Symlinked/junction runtime directory in an existing install must be replaced without pruning target files
    const externalDir = path.join(tmpDir, 'external-dir');
    fs.mkdirSync(externalDir, { recursive: true });
    fs.writeFileSync(path.join(externalDir, 'precious.txt'), 'do-not-delete', 'utf8');
    const targetSrcDir = path.join(freshTarget, 'src');
    fs.rmSync(targetSrcDir, { recursive: true, force: true });
    fs.symlinkSync(externalDir, targetSrcDir, process.platform === 'win32' ? 'junction' : 'dir');

    copyRuntimeFiles(srcRoot, freshTarget);
    assert.equal(fs.lstatSync(targetSrcDir).isSymbolicLink(), false);
    assert.equal(fs.readFileSync(path.join(externalDir, 'precious.txt'), 'utf8'), 'do-not-delete');
    assert.ok(fs.existsSync(path.join(freshTarget, 'src', 'mcp-server.mjs')));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('resolveCodexBinary ignores relative/root-relative PATH entries and returns fully qualified paths', () => {
  const winRejected = resolveCodexBinary(
    {
      PATH: `.${path.win32.delimiter}./bin${path.win32.delimiter}\\tools${path.win32.delimiter}C:relative${path.win32.delimiter}C:\\Trusted\\Codex`,
      LOCALAPPDATA: 'relative\\local',
    },
    {
      platform: 'win32',
      homedir: () => 'relative\\home',
      existsSync: (p) => p === 'C:\\Trusted\\Codex\\codex.exe' || /^(\.|\\|C:relative|relative)/i.test(p),
      statSync: () => ({ isFile: () => true }),
    }
  );
  assert.equal(winRejected.binPath, 'C:\\Trusted\\Codex\\codex.exe');
  assert.equal(winRejected.source, 'path');

  const winUncForward = resolveCodexBinary(
    { PATH: '//fileserver/share/codex-bin' },
    {
      platform: 'win32',
      homedir: () => 'relative\\home',
      existsSync: (p) => p === '\\\\fileserver\\share\\codex-bin\\codex.exe',
      statSync: () => ({ isFile: () => true }),
    }
  );
  assert.equal(winUncForward.binPath, '\\\\fileserver\\share\\codex-bin\\codex.exe');
  assert.equal(winUncForward.source, 'path');

  const posixResolved = resolveCodexBinary(
    { PATH: `.${path.posix.delimiter}./bin${path.posix.delimiter}/usr/local/bin` },
    {
      platform: 'linux',
      existsSync: (p) => p === '/usr/local/bin/codex' || p === 'codex' || p === 'bin/codex',
      statSync: () => ({ isFile: () => true }),
    }
  );
  assert.equal(posixResolved.binPath, '/usr/local/bin/codex');
  assert.equal(posixResolved.source, 'path');

  assert.throws(
    () =>
      resolveCodexBinary(
        { PATH: `.${path.posix.delimiter}relative/dir` },
        {
          platform: 'linux',
          existsSync: () => true,
          statSync: () => ({ isFile: () => true }),
        }
      ),
    /Codex CLI executable not found/i
  );
});

test('killProcessTree targets the POSIX process group and falls back to PID on ESRCH', async () => {
  const calls = [];
  const resGroup = await killProcessTree(5150, {
    platform: 'linux',
    timeoutMs: 20,
    killFn: (target, sig) => {
      calls.push([target, sig]);
    },
  });
  assert.equal(resGroup.ok, true);
  assert.equal(resGroup.method, 'sigkill');
  assert.deepEqual(calls, [
    [-5150, 'SIGTERM'],
    [-5150, 'SIGKILL'],
  ]);

  // If detached group is already gone (ESRCH on -pid), treat as already exited instead of falling back to positive PID
  const groupGoneCalls = [];
  const resGroupGone = await killProcessTree(6160, {
    platform: 'linux',
    timeoutMs: 20,
    killFn: (target, sig) => {
      groupGoneCalls.push([target, sig]);
      if (target < 0) {
        const err = new Error('ESRCH');
        err.code = 'ESRCH';
        throw err;
      }
    },
  });
  assert.equal(resGroupGone.ok, true);
  assert.equal(resGroupGone.method, 'already-exited');
  assert.deepEqual(groupGoneCalls, [[-6160, 'SIGTERM']]);

  // Non-group mode (processGroup: false) targets the PID directly
  const pidOnlyCalls = [];
  const resPidOnly = await killProcessTree(6161, {
    platform: 'linux',
    processGroup: false,
    timeoutMs: 20,
    killFn: (target, sig) => {
      pidOnlyCalls.push([target, sig]);
    },
  });
  assert.equal(resPidOnly.ok, true);
  assert.deepEqual(pidOnlyCalls, [
    [6161, 'SIGTERM'],
    [6161, 'SIGKILL'],
  ]);

  // If process group accepted SIGTERM and exited before SIGKILL, do NOT fall back to positive PID
  const noPidFallbackCalls = [];
  const resGroupGoneBeforeSigkill = await killProcessTree(7170, {
    platform: 'linux',
    timeoutMs: 20,
    killFn: (target, sig) => {
      noPidFallbackCalls.push([target, sig]);
      if (sig === 'SIGKILL' && target < 0) {
        const err = new Error('ESRCH');
        err.code = 'ESRCH';
        throw err;
      }
    },
  });
  assert.equal(resGroupGoneBeforeSigkill.ok, true);
  assert.deepEqual(noPidFallbackCalls, [
    [-7170, 'SIGTERM'],
    [-7170, 'SIGKILL'],
  ]);
});

test('resolveFallbackWorktreePath avoids attributing ambiguous or failed-baseline worktrees', () => {
  const single = resolveFallbackWorktreePath(['/repo'], ['/repo', '/wt-a']);
  assert.deepEqual(single, {
    path: '/wt-a',
    ambiguous: false,
    baselineFailed: false,
    candidates: ['/wt-a'],
  });

  const ambiguous = resolveFallbackWorktreePath(['/repo'], ['/repo', '/wt-a', '/wt-b']);
  assert.deepEqual(ambiguous, {
    path: null,
    ambiguous: true,
    baselineFailed: false,
    candidates: ['/wt-a', '/wt-b'],
  });

  const none = resolveFallbackWorktreePath(['/repo'], ['/repo']);
  assert.deepEqual(none, {
    path: null,
    ambiguous: false,
    baselineFailed: false,
    candidates: [],
  });

  const failedBaseline = resolveFallbackWorktreePath(null, ['/repo']);
  assert.deepEqual(failedBaseline, {
    path: null,
    ambiguous: false,
    baselineFailed: true,
    candidates: [],
  });

  const failedRun = resolveFallbackWorktreePath(['/repo'], ['/repo', '/wt-other'], {
    runSucceeded: false,
  });
  assert.deepEqual(failedRun, {
    path: null,
    ambiguous: true,
    baselineFailed: false,
    candidates: ['/wt-other'],
  });
});

test('composeCustomTargetReviewPrompt includes git diff --cached for uncommitted reviews', () => {
  const prompt = composeCustomTargetReviewPrompt({
    uncommitted: true,
    prompt: 'Check staged and unstaged edits',
  });
  assert.match(prompt, /git diff --cached/);
  assert.match(prompt, /git diff/);
  assert.match(prompt, /git status --short/);
});

test('SessionStore enforces boolean allow_untracked, onlyIfTracked, and post-await ledger consistency', async () => {
  const tmpDir = makeTempDir('cb-store-race-');
  const ledgerPath = path.join(tmpDir, 'sessions.json');
  const gateFile = path.join(tmpDir, 'archive-release.gate');
  const startedFile = path.join(tmpDir, 'archive-started.flag');
  const gatedCodexScript = path.join(tmpDir, 'gated-codex.mjs');
  fs.writeFileSync(
    gatedCodexScript,
    [
      "import fs from 'node:fs';",
      `const startedFile = ${JSON.stringify(startedFile)};`,
      `const gateFile = ${JSON.stringify(gateFile)};`,
      "fs.writeFileSync(startedFile, '1', 'utf8');",
      'const waitUntilReleased = () => {',
      '  if (fs.existsSync(gateFile)) process.exit(0);',
      '  setTimeout(waitUntilReleased, 10);',
      '};',
      'waitUntilReleased();',
    ].join('\n'),
    'utf8'
  );
  const env = {
    ...process.env,
    CODEX_BRIDGE_BIN: process.execPath,
    CODEX_BRIDGE_BIN_ARGS_PREFIX: JSON.stringify([gatedCodexScript]),
  };

  const waitForFile = async (filePath) => {
    for (let i = 0; i < 100; i += 1) {
      if (fs.existsSync(filePath)) return;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(`Timed out waiting for ${filePath}`);
  };

  try {
    const store = new SessionStore(ledgerPath);
    const id1 = '11111111-2222-4333-8444-555555555555';
    const id2 = '22222222-2222-4333-8444-555555555555';
    const personalId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

    // Object.prototype property names like "constructor" must not be mistaken for tracked session IDs
    assert.equal(
      store.recordSession({
        session_id: 'constructor',
        cwd: tmpDir,
        mode: 'read-only',
        summary: 'proto',
        onlyIfTracked: true,
      }),
      null
    );
    await assert.rejects(
      () => store.archiveSession({ session_id: 'constructor', env }),
      /not in codex-bridge's tracked ledger/i
    );

    // onlyIfTracked skips untracked personal session, updates tracked session
    assert.equal(
      store.recordSession({
        session_id: personalId,
        cwd: tmpDir,
        mode: 'read-only',
        summary: 'personal',
        onlyIfTracked: true,
      }),
      null
    );
    assert.equal(store.listSessions().length, 0);

    store.recordSession({ session_id: id1, cwd: tmpDir, mode: 'read-only', summary: 'one' });
    const updated = store.recordSession({
      session_id: id1,
      cwd: tmpDir,
      mode: 'read-only',
      summary: 'updated',
      onlyIfTracked: true,
    });
    assert.equal(updated.session_id, id1);

    await assert.rejects(
      () => store.deleteSession({ session_id: personalId, allow_untracked: 'false', env }),
      /must be a boolean/i
    );
    await assert.rejects(
      () => store.archiveSession({ session_id: personalId, allow_untracked: 'false', env }),
      /must be a boolean/i
    );

    // While archiveSession(id1) awaits CLI, another job records id2; id2 must NOT be overwritten.
    const archivePromise = store.archiveSession({ session_id: id1, env });
    await waitForFile(startedFile);
    store.recordSession({ session_id: id2, cwd: tmpDir, mode: 'read-only', summary: 'two' });
    fs.writeFileSync(gateFile, 'go', 'utf8');
    await archivePromise;

    const sessionsAfterArchive = store.listSessions();
    assert.equal(sessionsAfterArchive.length, 2);
    assert.equal(sessionsAfterArchive.find((s) => s.session_id === id1).status, 'archived');
    assert.equal(sessionsAfterArchive.find((s) => s.session_id === id2).status, 'active');

    // While archiveSession(id2) awaits CLI, deleteSession(id2) finishes first; archive must NOT resurrect id2.
    fs.rmSync(gateFile, { force: true });
    fs.rmSync(startedFile, { force: true });
    const archiveId2 = store.archiveSession({ session_id: id2, env });
    await waitForFile(startedFile);
    await store.deleteSession({
      session_id: id2,
      env: {
        ...env,
        CODEX_BRIDGE_BIN_ARGS_PREFIX: JSON.stringify([FAKE_CODEX_PATH]),
      },
    });
    fs.writeFileSync(gateFile, 'go', 'utf8');
    await archiveId2;

    assert.equal(
      store.listSessions().some((s) => s.session_id === id2),
      false
    );

    // Ledger entry mapped to null must not count as bridge-owned for destructive cleanup
    const nullSid = '55555555-2222-4333-8444-555555555555';
    fs.writeFileSync(
      ledgerPath,
      JSON.stringify({ version: 1, sessions: { [nullSid]: null } }, null, 2),
      'utf8'
    );
    await assert.rejects(
      () => store.deleteSession({ session_id: nullSid, env }),
      /not in codex-bridge's tracked ledger/i
    );

    // Corrupting the ledger mid-archive surfaces an explicit error instead of reporting false success
    const corruptId = '44444444-2222-4333-8444-555555555555';
    store.recordSession({ session_id: corruptId, cwd: tmpDir, mode: 'read-only', summary: 'corrupt' });
    fs.rmSync(gateFile, { force: true });
    fs.rmSync(startedFile, { force: true });
    const corruptArchive = store.archiveSession({ session_id: corruptId, env });
    await waitForFile(startedFile);
    fs.writeFileSync(ledgerPath, '{not-valid-json', 'utf8');
    fs.writeFileSync(gateFile, 'go', 'utf8');
    await assert.rejects(() => corruptArchive, /failed to update codex-bridge ledger/i);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('JobManager preserves personal session ownership on resume and returns output if ledger write fails', async () => {
  const workDir = makeTempDir('cb-jm-ledger-');
  const fakeCodexPath = FAKE_CODEX_PATH;
  const personalId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const ledgerPath = path.join(workDir, 'sessions.json');
  const realStore = new SessionStore(ledgerPath);

  try {
    const resumeManager = new JobManager({
      sessionStore: realStore,
      env: {
        ...process.env,
        CODEX_BRIDGE_TEST_MODE: '1',
        CODEX_BRIDGE_BIN: process.execPath,
        CODEX_BRIDGE_BIN_ARGS_PREFIX: JSON.stringify([fakeCodexPath]),
      },
      startRun: ({ spec }) => ({
        pid: 1,
        getProgress: () => ({ events_count: 1, last_event: 'turn.completed' }),
        cancel: async () => ({ ok: true }),
        donePromise: Promise.resolve({
          exitCode: 0,
          signal: null,
          spawnError: null,
          output: 'resumed personal output',
          stderr: '',
          policyBlocked: false,
          session_id: spec.session_id,
          usage: null,
          worktree: null,
          usedExecFallback: false,
        }),
      }),
    });

    const resumeSpec = validateExecInput({
      cwd: workDir,
      prompt: 'follow up',
      session_id: personalId,
    });
    const resumeResult = await resumeManager.startAndWait(resumeSpec);
    assert.equal(resumeResult.status, 'completed');
    assert.equal(resumeResult.session_id, personalId);
    assert.equal(realStore.listSessions().length, 0);

    const failingManager = new JobManager({
      sessionStore: {
        recordSession: () => {
          throw new Error('EACCES: ledger read-only');
        },
      },
      env: {
        ...process.env,
        CODEX_BRIDGE_TEST_MODE: '1',
        CODEX_BRIDGE_BIN: process.execPath,
        CODEX_BRIDGE_BIN_ARGS_PREFIX: JSON.stringify([fakeCodexPath]),
      },
      startRun: () => ({
        pid: 2,
        getProgress: () => ({ events_count: 1, last_event: 'turn.completed' }),
        cancel: async () => ({ ok: true }),
        donePromise: Promise.resolve({
          exitCode: 0,
          signal: null,
          spawnError: null,
          output: 'important codex answer',
          stderr: '',
          policyBlocked: false,
          session_id: '33333333-2222-4333-8444-555555555555',
          usage: null,
          worktree: null,
          usedExecFallback: false,
        }),
      }),
    });

    const newSpec = validateExecInput({
      cwd: workDir,
      prompt: 'save session',
      persist_session: true,
    });
    const res = await failingManager.startAndWait(newSpec);
    assert.equal(res.status, 'completed');
    assert.equal(res.output, 'important codex answer');
    assert.ok(Array.isArray(res.warnings));
    assert.match(res.warnings[0], /failed to update codex-bridge session ledger/i);
    assert.deepEqual(failingManager.getJobStatus(res.job_id), res);

    // shutdownAll awaits cancel() completion even when donePromise resolves immediately on SIGTERM
    let cancelFinished = false;
    let releaseDone;
    const shutdownManager = new JobManager({
      sessionStore: realStore,
      env: {
        ...process.env,
        CODEX_BRIDGE_TEST_MODE: '1',
        CODEX_BRIDGE_BIN: process.execPath,
        CODEX_BRIDGE_BIN_ARGS_PREFIX: JSON.stringify([fakeCodexPath]),
      },
      cancelGraceMs: 250,
      startRun: () => ({
        pid: 3,
        getProgress: () => ({ events_count: 1, last_event: 'turn.started' }),
        cancel: async () => {
          releaseDone({
            exitCode: null,
            signal: 'SIGTERM',
            spawnError: null,
            output: '',
            stderr: '',
            policyBlocked: false,
            session_id: null,
            usage: null,
            worktree: null,
            usedExecFallback: false,
          });
          await new Promise((r) => setTimeout(r, 40));
          cancelFinished = true;
          return { ok: true, method: 'sigkill' };
        },
        donePromise: new Promise((resolve) => {
          releaseDone = resolve;
        }),
      }),
    });

    const shutdownSpec = validateExecInput({ cwd: workDir, prompt: 'hang', wait_sec: 0.05 });
    const started = await shutdownManager.startAndWait(shutdownSpec);
    assert.equal(started.status, 'running');
    await shutdownManager.shutdownAll();
    assert.equal(cancelFinished, true);

    // Cancel keeps workspace-write lock held until cancel() finishes (even after donePromise settles)
    let lockCancelFinished = false;
    let releaseLockDone;
    const lockManager = new JobManager({
      sessionStore: realStore,
      env: {
        ...process.env,
        CODEX_BRIDGE_TEST_MODE: '1',
        CODEX_BRIDGE_BIN: process.execPath,
        CODEX_BRIDGE_BIN_ARGS_PREFIX: JSON.stringify([fakeCodexPath]),
      },
      cancelGraceMs: 250,
      startRun: ({ spec }) => {
        if (spec.prompt === 'first-writer') {
          return {
            pid: 4,
            getProgress: () => ({ events_count: 1, last_event: 'turn.started' }),
            cancel: async () => {
              releaseLockDone({
                exitCode: null,
                signal: 'SIGTERM',
                spawnError: null,
                output: '',
                stderr: '',
                policyBlocked: false,
                session_id: null,
                usage: null,
                worktree: null,
                usedExecFallback: false,
              });
              await new Promise((r) => setTimeout(r, 60));
              lockCancelFinished = true;
              return { ok: true, method: 'sigkill' };
            },
            donePromise: new Promise((resolve) => {
              releaseLockDone = resolve;
            }),
          };
        }
        return {
          pid: 5,
          getProgress: () => ({ events_count: 1, last_event: 'turn.completed' }),
          cancel: async () => ({ ok: true }),
          donePromise: Promise.resolve({
            exitCode: 0,
            signal: null,
            spawnError: null,
            output: 'second writer ok',
            stderr: '',
            policyBlocked: false,
            session_id: null,
            usage: null,
            worktree: null,
            usedExecFallback: false,
          }),
        };
      },
    });
    const writeSpec1 = validateExecInput({
      cwd: workDir,
      mode: 'workspace-write',
      prompt: 'first-writer',
      wait_sec: 0.05,
    });
    const writeSpec2 = validateExecInput({
      cwd: workDir,
      mode: 'workspace-write',
      prompt: 'second-writer',
      wait_sec: 0.05,
    });
    const startedLock = await lockManager.startAndWait(writeSpec1);
    const cancelPromise1 = lockManager.cancelJob(startedLock.job_id);
    const cancelPromise2 = lockManager.shutdownAll();
    await new Promise((r) => setTimeout(r, 15));
    await assert.rejects(() => lockManager.startAndWait(writeSpec2), /already running/i);
    const [earlyCancel] = await Promise.all([cancelPromise1, cancelPromise2]);
    assert.equal(earlyCancel.status, 'cancelled');
    assert.equal(lockCancelFinished, true);
    const secondWriter = await lockManager.startAndWait(writeSpec2);
    assert.equal(secondWriter.status, 'completed');

    // If parent exits during cancellation while tree termination fails (ok: false),
    // keep status cancel_failed, keep lock held, and never retry cancel against an exited parent PID.
    let cancelCalls = 0;
    const failTreeManager = new JobManager({
      sessionStore: realStore,
      env: {
        ...process.env,
        CODEX_BRIDGE_TEST_MODE: '1',
        CODEX_BRIDGE_BIN: process.execPath,
        CODEX_BRIDGE_BIN_ARGS_PREFIX: JSON.stringify([fakeCodexPath]),
      },
      cancelGraceMs: 100,
      startRun: ({ spec }) => {
        if (spec.prompt === 'fail-tree') {
          let releaseParent;
          return {
            pid: 7,
            getProgress: () => ({ events_count: 1, last_event: 'turn.started' }),
            cancel: async () => {
              cancelCalls += 1;
              // Fail tree termination BEFORE parent exits so activeCancelPromise already settled first
              setTimeout(() => {
                releaseParent({
                  exitCode: null,
                  signal: 'SIGTERM',
                  spawnError: null,
                  output: '',
                  stderr: '',
                  policyBlocked: false,
                  session_id: null,
                  usage: null,
                  worktree: null,
                  usedExecFallback: false,
                });
              }, 15);
              return { ok: false, error: 'SIGKILL EPERM on group' };
            },
            donePromise: new Promise((resolve) => {
              releaseParent = resolve;
            }),
          };
        }
        return {
          pid: 8,
          getProgress: () => ({ events_count: 1, last_event: 'turn.completed' }),
          cancel: async () => ({ ok: true }),
          donePromise: Promise.resolve({
            exitCode: 0,
            signal: null,
            spawnError: null,
            output: 'unlocked ok',
            stderr: '',
            policyBlocked: false,
            session_id: null,
            usage: null,
            worktree: null,
            usedExecFallback: false,
          }),
        };
      },
    });
    const failTreeSpec = validateExecInput(
      { cwd: workDir, mode: 'workspace-write', prompt: 'fail-tree', wait_sec: 0.05 },
      { ...process.env, CODEX_BRIDGE_TEST_MODE: '1' }
    );
    const afterUnlockSpec = validateExecInput(
      { cwd: workDir, mode: 'workspace-write', prompt: 'after-unlock', wait_sec: 0.05 },
      { ...process.env, CODEX_BRIDGE_TEST_MODE: '1' }
    );
    const startedFailTree = await failTreeManager.startAndWait(failTreeSpec);
    const failedCancel = await failTreeManager.cancelJob(startedFailTree.job_id);
    assert.equal(failedCancel.status, 'cancel_failed');
    assert.match(failedCancel.error, /process-tree termination failed/i);

    const repeatedCancel = await failTreeManager.cancelJob(startedFailTree.job_id);
    assert.equal(repeatedCancel.status, 'cancel_failed');
    assert.equal(cancelCalls, 1);

    // Once parent exited, workspace lock is released so subsequent jobs are not permanently deadlocked
    const afterUnlockRes = await failTreeManager.startAndWait(afterUnlockSpec);
    assert.equal(afterUnlockRes.status, 'completed');
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('JobManager max_runtime_sec retries failed timeout cancel and preserves timed_out status on late zero exit', async () => {
  const workDir = makeTempDir('cb-timeout-retry-');
  const fakeCodexPath = FAKE_CODEX_PATH;
  const recordedSessions = [];
  let runIndex = 0;
  let retryCancelCalls = 0;
  let persistentCancelCalls = 0;
  let releasePersistent;

  try {
    const manager = new JobManager({
      sessionStore: {
        recordSession: (entry) => recordedSessions.push(entry),
      },
      env: {
        ...process.env,
        CODEX_BRIDGE_TEST_MODE: '1',
        CODEX_BRIDGE_BIN: process.execPath,
        CODEX_BRIDGE_BIN_ARGS_PREFIX: JSON.stringify([fakeCodexPath]),
      },
      cancelGraceMs: 25,
      startRun: () => {
        runIndex += 1;
        if (runIndex === 1) {
          // Job 1: first timeout cancel fails, second retry kills the process cleanly.
          let release1;
          return {
            pid: 200001,
            getProgress: () => ({ events_count: 1, last_event: 'turn.started' }),
            cancel: async () => {
              retryCancelCalls += 1;
              if (retryCancelCalls === 1) {
                return { ok: false, error: 'transient taskkill failure' };
              }
              setTimeout(() => {
                release1({
                  exitCode: 1,
                  signal: 'SIGTERM',
                  spawnError: null,
                  output: '',
                  stderr: '',
                  policyBlocked: false,
                  session_id: 'sess-retry',
                  usage: null,
                  worktree: null,
                  usedExecFallback: false,
                });
              }, 5);
              return { ok: true, method: 'taskkill' };
            },
            donePromise: new Promise((resolve) => {
              release1 = resolve;
            }),
          };
        }
        // Job 2: all timeout cancel attempts fail; process later exits with code 0.
        return {
          pid: 200002,
          getProgress: () => ({ events_count: 1, last_event: 'turn.started' }),
          cancel: async () => {
            persistentCancelCalls += 1;
            return { ok: false, error: 'Access denied' };
          },
          donePromise: new Promise((resolve) => {
            releasePersistent = resolve;
          }),
        };
      },
    });

    const spec1 = {
      ...validateExecInput(
        { cwd: workDir, mode: 'workspace-write', prompt: 'timeout-retry', wait_sec: 0.05, persist_session: true },
        { ...process.env, CODEX_BRIDGE_TEST_MODE: '1' }
      ),
      max_runtime_sec: 0.02,
    };
    const res1 = await manager.startAndWait(spec1);
    const final1 = res1.status === 'running' ? await manager.waitJob(res1.job_id, 1) : res1;
    assert.equal(final1.status, 'timed_out');
    assert.equal(retryCancelCalls, 2);

    const spec2 = {
      ...validateExecInput(
        { cwd: workDir, mode: 'workspace-write', prompt: 'timeout-late-exit', wait_sec: 0.05, persist_session: true },
        { ...process.env, CODEX_BRIDGE_TEST_MODE: '1' }
      ),
      max_runtime_sec: 0.02,
    };
    const started2 = await manager.startAndWait(spec2);
    assert.equal(started2.status, 'running');

    // Wait long enough for all 3 bounded timeout cancel attempts to complete.
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(persistentCancelCalls, 3);
    assert.equal(manager.getJobStatus(started2.job_id).status, 'running');

    // Write lock remains held while the OS process has not exited.
    await assert.rejects(() => manager.startAndWait(spec2), /already running/i);

    // Late natural exit with code 0 must still be reported as 'timed_out', never 'completed'.
    releasePersistent({
      exitCode: 0,
      signal: null,
      spawnError: null,
      output: 'late zero exit',
      stderr: '',
      policyBlocked: false,
      session_id: 'sess-late',
      usage: null,
      worktree: null,
      usedExecFallback: false,
    });
    const final2 = await manager.waitJob(started2.job_id, 1);
    assert.equal(final2.status, 'timed_out');
    assert.equal(recordedSessions.length, 0);

    // Job 3: child has already exited while pipes are still draining; timeout must not retry PID kill.
    let exitedJobCancelCalls = 0;
    let exitedFlag = false;
    let releaseExited;
    const exitedManager = new JobManager({
      sessionStore: { recordSession: () => {} },
      env: {
        ...process.env,
        CODEX_BRIDGE_TEST_MODE: '1',
        CODEX_BRIDGE_BIN: process.execPath,
        CODEX_BRIDGE_BIN_ARGS_PREFIX: JSON.stringify([fakeCodexPath]),
      },
      cancelGraceMs: 25,
      startRun: () => ({
        pid: 200003,
        hasExited: () => exitedFlag,
        getProgress: () => ({ events_count: 1, last_event: 'turn.started' }),
        cancel: async () => {
          exitedJobCancelCalls += 1;
          exitedFlag = true;
          return { ok: false, error: 'transient failure while exiting' };
        },
        donePromise: new Promise((resolve) => {
          releaseExited = resolve;
        }),
      }),
    });
    const spec3 = {
      ...validateExecInput(
        { cwd: workDir, mode: 'workspace-write', prompt: 'timeout-exited-child', wait_sec: 0.05 },
        { ...process.env, CODEX_BRIDGE_TEST_MODE: '1' }
      ),
      max_runtime_sec: 0.02,
    };
    const started3 = await exitedManager.startAndWait(spec3);
    assert.equal(started3.status, 'running');
    await new Promise((r) => setTimeout(r, 140));
    assert.equal(exitedJobCancelCalls, 1);
    releaseExited({
      exitCode: 0,
      signal: null,
      spawnError: null,
      output: '',
      stderr: '',
      policyBlocked: false,
      session_id: null,
      usage: null,
      worktree: null,
      usedExecFallback: false,
    });
    assert.equal((await exitedManager.waitJob(started3.job_id, 1)).status, 'timed_out');

    // Job 4: shutdownAll() clears queued timeout retries and prevents post-shutdown cancel calls.
    let shutdownCancelCalls = 0;
    let releaseShutdown;
    const shutdownRetryManager = new JobManager({
      sessionStore: { recordSession: () => {} },
      env: {
        ...process.env,
        CODEX_BRIDGE_TEST_MODE: '1',
        CODEX_BRIDGE_BIN: process.execPath,
        CODEX_BRIDGE_BIN_ARGS_PREFIX: JSON.stringify([fakeCodexPath]),
      },
      cancelGraceMs: 40,
      startRun: () => ({
        pid: 200004,
        hasExited: () => false,
        getProgress: () => ({ events_count: 1, last_event: 'turn.started' }),
        cancel: async () => {
          shutdownCancelCalls += 1;
          return { ok: false, error: 'Access denied' };
        },
        donePromise: new Promise((resolve) => {
          releaseShutdown = resolve;
        }),
      }),
    });
    const spec4 = {
      ...validateExecInput(
        { cwd: workDir, mode: 'read-only', prompt: 'timeout-shutdown', wait_sec: 0.05 },
        { ...process.env, CODEX_BRIDGE_TEST_MODE: '1' }
      ),
      max_runtime_sec: 0.02,
    };
    await shutdownRetryManager.startAndWait(spec4);
    await new Promise((r) => setTimeout(r, 70));
    await shutdownRetryManager.shutdownAll();
    const callsAfterShutdown = shutdownCancelCalls;
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(shutdownCancelCalls, callsAfterShutdown);
    releaseShutdown({
      exitCode: 0,
      signal: null,
      spawnError: null,
      output: '',
      stderr: '',
      policyBlocked: false,
      session_id: null,
      usage: null,
      worktree: null,
      usedExecFallback: false,
    });
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('resolveTaskkillBinary and resolvePowershellBinary fall back across SystemRoot/WINDIR and handle case-insensitive env keys', () => {
  const validFiles = new Set([
    'C:\\RealWindows\\System32\\taskkill.exe',
    'C:\\RealWindows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    'C:\\LowerRoot\\System32\\taskkill.exe',
    'C:\\LowerRoot\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
  ]);
  const deps = {
    platform: 'win32',
    existsSync: (p) => validFiles.has(p),
    statSync: () => ({ isFile: () => true }),
  };

  assert.equal(
    resolveTaskkillBinary({ SystemRoot: 'C:\\MissingWindows', WINDIR: 'C:\\RealWindows' }, deps),
    'C:\\RealWindows\\System32\\taskkill.exe'
  );
  assert.equal(
    resolvePowershellBinary({ SystemRoot: 'C:\\MissingWindows', windir: 'C:\\RealWindows' }, deps),
    'C:\\RealWindows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
  );
  assert.equal(
    resolveTaskkillBinary({ systemroot: 'C:\\LowerRoot' }, deps),
    'C:\\LowerRoot\\System32\\taskkill.exe'
  );
  assert.equal(
    resolvePowershellBinary({ SYSTEMROOT: 'C:\\LowerRoot' }, deps),
    'C:\\LowerRoot\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
  );
  assert.equal(resolvePowershellBinary({}, deps), null);
});

test('killProcessTree on Windows fails closed when taskkill fails even if root PID is gone', async () => {
  const deadRootKillFn = () => {
    const err = new Error('ESRCH');
    err.code = 'ESRCH';
    throw err;
  };
  const taskkillBin = 'C:\\Windows\\System32\\taskkill.exe';

  // 1. Partial tree kill (exit code 1: root killed, child access denied) must NOT become ok: true
  const partialFailure = await killProcessTree(42424, {
    platform: 'win32',
    taskkillBin,
    execFileFn: (_bin, _args, _opts, cb) => {
      const err = new Error('Command failed');
      err.code = 1;
      cb(
        err,
        'SUCCESS: The process with PID 42424 has been terminated.\r\n',
        'ERROR: The process with PID 42425 could not be terminated.\r\nReason: Access is denied.'
      );
    },
    killFn: deadRootKillFn,
  });
  assert.equal(partialFailure.ok, false);
  assert.match(partialFailure.error, /Access is denied/);

  // 2. Timeout while root is already gone must fail closed
  const timedOutDeadRoot = await killProcessTree(42424, {
    platform: 'win32',
    taskkillBin,
    execFileFn: (_bin, _args, _opts, cb) => {
      const err = new Error('timed out');
      err.killed = true;
      cb(err, '', '');
    },
    killFn: deadRootKillFn,
  });
  assert.equal(timedOutDeadRoot.ok, false);
  assert.equal(timedOutDeadRoot.timedOut, true);

  // 3. OS/spawn error (string err.code) while root is gone must fail closed
  const spawnErrDeadRoot = await killProcessTree(42424, {
    platform: 'win32',
    taskkillBin,
    execFileFn: (_bin, _args, _opts, cb) => {
      const err = new Error('spawn EPERM');
      err.code = 'EPERM';
      cb(err, '', '');
    },
    killFn: deadRootKillFn,
  });
  assert.equal(spawnErrDeadRoot.ok, false);

  // 4. Non-128 numeric exit code with localized stderr must fail closed
  const localizedErr = await killProcessTree(42424, {
    platform: 'win32',
    taskkillBin,
    execFileFn: (_bin, _args, _opts, cb) => {
      const err = new Error('failed');
      err.code = 1;
      cb(err, '', 'FEHLER: Zugriff verweigert.');
    },
    killFn: deadRootKillFn,
  });
  assert.equal(localizedErr.ok, false);
  assert.equal(
    isTaskkillRootNotFoundError({ code: 128 }, '', 'FEHLER: Prozess nicht gefunden.', 42424),
    true
  );
  assert.equal(
    isTaskkillRootNotFoundError({ code: 1 }, '', 'ERROR: The process "42424" not found.', 42424),
    false
  );

  // 5. Exit code 128 + descendant inspection
  const noDescendants = await killProcessTree(42424, {
    platform: 'win32',
    taskkillBin,
    execFileFn: (_bin, _args, _opts, cb) => {
      const err = new Error('not found');
      err.code = 128;
      cb(err, '', 'FEHLER: Prozess nicht gefunden.');
    },
    killFn: deadRootKillFn,
    findDescendantsFn: async () => ({ ok: true, pids: [] }),
  });
  assert.equal(noDescendants.ok, true);
  assert.equal(noDescendants.method, 'taskkill-already-exited');

  const killedPids = [];
  const killedDescendants = await killProcessTree(42424, {
    platform: 'win32',
    taskkillBin,
    execFileFn: (_bin, args, _opts, cb) => {
      const targetPid = Number(args.at(-1));
      killedPids.push(targetPid);
      if (targetPid === 42424) {
        const err = new Error('not found');
        err.code = 128;
        cb(err, '', 'ERROR: The process "42424" not found.');
        return;
      }
      cb(null, `SUCCESS: killed ${targetPid}`, '');
    },
    killFn: deadRootKillFn,
    findDescendantsFn: async () => ({ ok: true, pids: [55555] }),
  });
  assert.equal(killedDescendants.ok, true);
  assert.equal(killedDescendants.method, 'taskkill-descendants');
  assert.deepEqual(killedPids, [42424, 55555]);

  const descendantKillFailed = await killProcessTree(42424, {
    platform: 'win32',
    taskkillBin,
    execFileFn: (_bin, args, _opts, cb) => {
      const targetPid = Number(args.at(-1));
      if (targetPid === 42424) {
        const err = new Error('not found');
        err.code = 128;
        cb(err, '', '');
        return;
      }
      const err = new Error('Access denied');
      err.code = 1;
      cb(err, '', 'ERROR: Access is denied.');
    },
    killFn: deadRootKillFn,
    findDescendantsFn: async () => ({ ok: true, pids: [55555] }),
  });
  assert.equal(descendantKillFailed.ok, false);
  assert.equal(descendantKillFailed.method, 'taskkill-descendants');
  assert.match(descendantKillFailed.error, /55555/);

  const lookupFailed = await killProcessTree(42424, {
    platform: 'win32',
    taskkillBin,
    execFileFn: (_bin, _args, _opts, cb) => {
      const err = new Error('not found');
      err.code = 128;
      cb(err, '', '');
    },
    killFn: deadRootKillFn,
    findDescendantsFn: async () => ({ ok: false, pids: [], error: 'CIM query failed' }),
  });
  assert.equal(lookupFailed.ok, false);
  assert.match(lookupFailed.error, /CIM query failed/);

  // 6. findWindowsDescendants filters PID reuse via CreationDate and fails closed when powershell.exe missing
  const missingPs = await findWindowsDescendants(42424, { powershellBin: null });
  assert.equal(missingPs.ok, false);
  assert.match(missingPs.error, /powershell\.exe not found/i);

  const nowMs = 1_700_000_000_000;
  const filteredDescendants = await findWindowsDescendants(42424, {
    powershellBin: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    spawnedAtMs: nowMs,
    execFileFn: (_bin, _args, _opts, cb) => {
      cb(null, `42424,${nowMs}\n1001,${nowMs - 5000}\n1002,${nowMs + 50}\n1002,${nowMs + 50}\n`, '');
    },
  });
  assert.deepEqual(filteredDescendants, { ok: true, pids: [1002] });
});

test('startCodexRun + JobManager: second cancel after failed tree kill while childExited=true never returns cancelled', async () => {
  const workDir = makeTempDir('cb-post-exit-cancel-');
  const scriptPath = path.join(workDir, 'exit-with-pipe.mjs');
  const gatePath = path.join(workDir, 'release-pipe.gate');
  fs.writeFileSync(
    scriptPath,
    [
      "import { spawn } from 'node:child_process';",
      `const child = spawn(process.execPath, ['-e', ${JSON.stringify(
        `const fs = require('node:fs'); const t = setInterval(() => { if (fs.existsSync(${JSON.stringify(gatePath)})) { clearInterval(t); process.exit(0); } }, 15);`
      )}], { detached: true, stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true });`,
      'child.unref();',
      "child.on('spawn', () => process.exit(0));",
    ].join('\n'),
    'utf8'
  );

  let killCalls = 0;
  let sawRootAlreadyExited = false;
  try {
    const manager = new JobManager({
      sessionStore: { recordSession: () => {} },
      env: {
        ...process.env,
        CODEX_BRIDGE_TEST_MODE: '1',
        CODEX_BRIDGE_BIN: process.execPath,
        CODEX_BRIDGE_BIN_ARGS_PREFIX: JSON.stringify([scriptPath]),
      },
      cancelGraceMs: 40,
      startRun: ({ spec, env }) =>
        startCodexRun({
          binPath: process.execPath,
          prefixArgs: [scriptPath],
          spec,
          env,
          killProcessTreeFn: async (_pid, opts) => {
            killCalls += 1;
            if (opts?.rootAlreadyExited) {
              sawRootAlreadyExited = true;
            }
            return { ok: false, method: 'taskkill', error: 'Access denied to descendant' };
          },
        }),
    });

    const spec = validateExecInput(
      { cwd: workDir, mode: 'workspace-write', prompt: 'orphan pipe', wait_sec: 0.05 },
      { ...process.env, CODEX_BRIDGE_TEST_MODE: '1' }
    );
    const started = await manager.startAndWait(spec);
    assert.equal(started.status, 'running');

    // Wait briefly so parent exits (childExited=true) while child still holds pipe open (pipesClosed=false)
    for (let i = 0; i < 40; i += 1) {
      if (manager.jobs.get(started.job_id)?.run.hasExited()) break;
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(manager.jobs.get(started.job_id).run.hasExited(), true);
    assert.equal(manager.jobs.get(started.job_id).run.hasClosed(), false);

    const cancel1 = await manager.cancelJob(started.job_id);
    assert.equal(cancel1.status, 'cancel_failed');
    const cancel2 = await manager.cancelJob(started.job_id);
    assert.equal(cancel2.status, 'cancel_failed');
    assert.ok(killCalls >= 2);
    if (process.platform === 'win32') {
      assert.equal(sawRootAlreadyExited, true);
    }

    fs.writeFileSync(gatePath, 'done', 'utf8');
    const finalRes = await manager.waitJob(started.job_id, 2);
    assert.equal(finalRes.status, 'cancel_failed');
    assert.match(finalRes.error, /process-tree termination failed/i);
  } finally {
    fs.writeFileSync(gatePath, 'done', 'utf8');
    await new Promise((r) => setTimeout(r, 40));
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

if (process.platform === 'win32') {
  test('Windows startCodexRun.cancel kills surviving descendant process after root exits', async () => {
    const workDir = makeTempDir('cb-win-descendant-');
    const launcherPath = path.join(workDir, 'spawn-orphan.mjs');
    fs.writeFileSync(
      launcherPath,
      [
        "import os from 'node:os';",
        "import { spawn } from 'node:child_process';",
        "const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { cwd: os.tmpdir(), detached: true, stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true });",
        'child.unref();',
        "child.on('spawn', () => {",
        '  console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: String(child.pid) } }));',
        '  process.exit(0);',
        '});',
      ].join('\n'),
      'utf8'
    );

    let descendantPid = null;
    try {
      const spec = validateExecInput(
        { cwd: workDir, mode: 'read-only', prompt: 'spawn orphan', wait_sec: 1 },
        { ...process.env, CODEX_BRIDGE_TEST_MODE: '1' }
      );
      const run = startCodexRun({
        binPath: process.execPath,
        prefixArgs: [launcherPath],
        spec,
        env: { ...process.env, CODEX_BRIDGE_TEST_MODE: '1' },
      });
      for (let i = 0; i < 60; i += 1) {
        if (run.hasExited() && run.getProgress().events_count > 0) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal(run.hasExited(), true);
      assert.equal(run.hasClosed(), false);

      const cancelRes = await run.cancel();
      assert.equal(cancelRes.ok, true);
      assert.equal(cancelRes.method, 'taskkill-descendants');
      const doneRes = await run.donePromise;
      descendantPid = Number(doneRes.output.trim());
      assert.ok(Number.isInteger(descendantPid) && descendantPid > 0);
      assert.throws(() => process.kill(descendantPid, 0), /ESRCH/);
      descendantPid = null;
    } finally {
      if (descendantPid) {
        try {
          process.kill(descendantPid, 'SIGKILL');
        } catch {
          // already exited
        }
      }
      fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 40 });
    }
  });
}

test('JobManager enforces max_runtime_sec on late exit, stale cancel race, exhausted retries, and shutdown', async () => {
  const workDir = makeTempDir('cb-runtime-edges-');
  const fakeCodexPath = FAKE_CODEX_PATH;
  const recordedSessions = [];
  const baseEnv = {
    ...process.env,
    CODEX_BRIDGE_TEST_MODE: '1',
    CODEX_BRIDGE_BIN: process.execPath,
    CODEX_BRIDGE_BIN_ARGS_PREFIX: JSON.stringify([fakeCodexPath]),
  };

  try {
    // 1. Late zero exit beating ttlTimer (via event-loop stall past deadlineMonoMs) reports timed_out with 0 cancel calls
    let releaseLateBeat;
    let beatCancelCalls = 0;
    const beatManager = new JobManager({
      sessionStore: { recordSession: (s) => recordedSessions.push(s) },
      env: baseEnv,
      cancelGraceMs: 25,
      startRun: () => ({
        pid: 300001,
        getProgress: () => ({ events_count: 1, last_event: 'turn.started' }),
        cancel: async () => {
          beatCancelCalls += 1;
          return { ok: true };
        },
        donePromise: new Promise((resolve) => {
          releaseLateBeat = resolve;
        }),
      }),
    });
    const beatSpec = {
      ...validateExecInput(
        { cwd: workDir, mode: 'workspace-write', prompt: 'beat-timer', wait_sec: 0.05, persist_session: true },
        baseEnv
      ),
      max_runtime_sec: 0.08,
    };
    const beatStart = await beatManager.startAndWait(beatSpec);
    assert.equal(beatStart.status, 'running');
    assert.equal(beatCancelCalls, 0);
    const blockEnd = Date.now() + 60;
    while (Date.now() < blockEnd) {
      // Simulate synchronous event-loop stall past max_runtime_sec so donePromise resolves before ttlTimer fires
    }
    releaseLateBeat({
      exitCode: 0,
      signal: null,
      spawnError: null,
      output: 'too late',
      stderr: '',
      policyBlocked: false,
      session_id: 'sess-beat-timer',
      usage: null,
      worktree: null,
      usedExecFallback: false,
    });
    const beatFinal = await beatManager.waitJob(beatStart.job_id, 1);
    assert.equal(beatFinal.status, 'timed_out');
    assert.equal(beatCancelCalls, 0);
    assert.equal(recordedSessions.length, 0);

    // 2. Stale cancel promise from attempt 1 resolving ok:true after attempt 2 failed cannot mask cancel_failed
    let releaseStale;
    let cancelAttempt = 0;
    const staleManager = new JobManager({
      sessionStore: { recordSession: () => {} },
      env: baseEnv,
      cancelGraceMs: 45,
      startRun: () => ({
        pid: 300002,
        getProgress: () => ({ events_count: 1, last_event: 'turn.started' }),
        cancel: () => {
          cancelAttempt += 1;
          if (cancelAttempt === 1) {
            return new Promise((resolve) => {
              setTimeout(() => resolve({ ok: true, method: 'stale' }), 65);
            });
          }
          return Promise.resolve({ ok: false, error: 'attempt 2 denied' });
        },
        donePromise: new Promise((resolve) => {
          releaseStale = resolve;
        }),
      }),
    });
    const staleSpec = validateExecInput(
      { cwd: workDir, mode: 'read-only', prompt: 'stale-cancel', wait_sec: 0.05 },
      baseEnv
    );
    const staleStart = await staleManager.startAndWait(staleSpec);
    const c1 = await staleManager.cancelJob(staleStart.job_id);
    assert.equal(c1.status, 'cancel_failed');
    const c2Promise = staleManager.cancelJob(staleStart.job_id);
    // Let stale attempt 1 resolve ok:true while attempt 2 is active, then finish process within attempt 2's grace window
    setTimeout(() => {
      releaseStale({
        exitCode: 0,
        signal: null,
        spawnError: null,
        output: '',
        stderr: '',
        policyBlocked: false,
        session_id: null,
        usage: null,
        worktree: null,
        usedExecFallback: false,
      });
    }, 30);
    const c2 = await c2Promise;
    assert.equal(c2.status, 'cancel_failed');
    assert.match(c2.error, /attempt 2 denied/);
    const staleFinal = await staleManager.waitJob(staleStart.job_id, 1);
    assert.equal(staleFinal.status, 'cancel_failed');
    assert.match(staleFinal.error, /attempt 2 denied/);

    // 3. Long wait_sec wakes promptly once maxTimeoutCancelAttempts are exhausted
    let releaseExhaust;
    const exhaustManager = new JobManager({
      sessionStore: { recordSession: () => {} },
      env: baseEnv,
      cancelGraceMs: 20,
      maxTimeoutCancelAttempts: 3,
      startRun: () => ({
        pid: 300003,
        getProgress: () => ({ events_count: 1, last_event: 'turn.started' }),
        cancel: async () => ({ ok: false, error: 'Access denied' }),
        donePromise: new Promise((resolve) => {
          releaseExhaust = resolve;
        }),
      }),
    });
    const exhaustSpec = {
      ...validateExecInput(
        { cwd: workDir, mode: 'workspace-write', prompt: 'exhaust-wake', wait_sec: 5 },
        baseEnv
      ),
      max_runtime_sec: 0.02,
    };
    const t0 = Date.now();
    const exhaustStart = await exhaustManager.startAndWait(exhaustSpec);
    const wakeElapsedMs = Date.now() - t0;
    assert.ok(wakeElapsedMs < 1000, `Expected prompt wakeup, took ${wakeElapsedMs}ms`);
    assert.equal(exhaustStart.status, 'running');
    assert.equal(exhaustStart.timed_out, true);
    assert.equal(exhaustStart.timeout_cancel_exhausted, true);
    assert.equal(exhaustStart.timeout_cancel_attempts, 3);
    assert.equal(exhaustStart.cancel_error, 'Access denied');
    assert.equal(
      exhaustManager.listJobs().find((j) => j.job_id === exhaustStart.job_id).timed_out,
      true
    );

    // waitJob after exhaustion does not spin-return immediately and waits up to wait_sec for donePromise
    const waitAfterExhaust = await exhaustManager.waitJob(exhaustStart.job_id, 0.06);
    assert.equal(waitAfterExhaust.status, 'running');
    assert.equal(waitAfterExhaust.timeout_cancel_exhausted, true);

    releaseExhaust({
      exitCode: 0,
      signal: null,
      spawnError: null,
      output: 'eventual exit',
      stderr: '',
      policyBlocked: false,
      session_id: null,
      usage: null,
      worktree: null,
      usedExecFallback: false,
    });
    const exhaustFinal = await exhaustManager.waitJob(exhaustStart.job_id, 1);
    assert.equal(exhaustFinal.status, 'timed_out');
    assert.match(exhaustFinal.error, /exceeded max_runtime_sec/i);

    // 4. Timeout cancel where root exits while tree kill failed & pipes drain past graceMs -> retries exhaust & finalizes cancel_failed with timed_out: true
    let releasePipeDrain;
    let pipeDrainExited = false;
    let pipeDrainCancelCalls = 0;
    const drainFailManager = new JobManager({
      sessionStore: { recordSession: () => {} },
      env: baseEnv,
      cancelGraceMs: 25,
      maxTimeoutCancelAttempts: 2,
      startRun: () => ({
        pid: 300004,
        hasExited: () => pipeDrainExited,
        hasClosed: () => false,
        getProgress: () => ({ events_count: 1, last_event: 'turn.started' }),
        cancel: async () => {
          pipeDrainCancelCalls += 1;
          pipeDrainExited = true;
          return { ok: false, error: 'descendant EPERM' };
        },
        donePromise: new Promise((resolve) => {
          releasePipeDrain = resolve;
        }),
      }),
    });
    const drainSpec = {
      ...validateExecInput(
        { cwd: workDir, mode: 'read-only', prompt: 'drain-fail', wait_sec: 5 },
        baseEnv
      ),
      max_runtime_sec: 0.02,
    };
    const drainStarted = await drainFailManager.startAndWait(drainSpec);
    assert.equal(drainStarted.status, 'running');
    assert.equal(drainStarted.timed_out, true);
    assert.equal(drainStarted.timeout_cancel_exhausted, true);
    assert.equal(pipeDrainCancelCalls, 2);
    releasePipeDrain({
      exitCode: 0,
      signal: null,
      spawnError: null,
      output: '',
      stderr: '',
      policyBlocked: false,
      session_id: null,
      usage: null,
      worktree: null,
      usedExecFallback: false,
    });
    const drainFinal = await drainFailManager.waitJob(drainStarted.job_id, 1);
    assert.equal(drainFinal.status, 'cancel_failed');
    assert.equal(drainFinal.timed_out, true);
    assert.match(drainFinal.error, /max_runtime_sec/i);

    // 5. shutdownAll() before deadline + failed cancel + late post-deadline exit -> timed_out; new job still enforces max_runtime_sec
    let shutdownRunIdx = 0;
    let releaseBeforeShutdown;
    let releaseAfterShutdown;
    const reuseManager = new JobManager({
      sessionStore: { recordSession: () => {} },
      env: baseEnv,
      cancelGraceMs: 20,
      startRun: () => {
        shutdownRunIdx += 1;
        if (shutdownRunIdx === 1) {
          return {
            pid: 300005,
            getProgress: () => ({ events_count: 1, last_event: 'turn.started' }),
            cancel: async () => ({ ok: false, error: 'still alive during shutdown' }),
            donePromise: new Promise((resolve) => {
              releaseBeforeShutdown = resolve;
            }),
          };
        }
        return {
          pid: 300006,
          getProgress: () => ({ events_count: 1, last_event: 'turn.started' }),
          cancel: async () => {
            setTimeout(() => {
              releaseAfterShutdown({
                exitCode: 1,
                signal: 'SIGTERM',
                spawnError: null,
                output: '',
                stderr: '',
                policyBlocked: false,
                session_id: null,
                usage: null,
                worktree: null,
                usedExecFallback: false,
              });
            }, 5);
            return { ok: true };
          },
          donePromise: new Promise((resolve) => {
            releaseAfterShutdown = resolve;
          }),
        };
      },
    });
    const job1Start = await reuseManager.startAndWait({
      ...validateExecInput({ cwd: workDir, mode: 'read-only', prompt: 'pre-shutdown', wait_sec: 0.05 }, baseEnv),
      max_runtime_sec: 0.04,
    });
    await reuseManager.shutdownAll();
    await new Promise((r) => setTimeout(r, 60));
    releaseBeforeShutdown({
      exitCode: 0,
      signal: null,
      spawnError: null,
      output: 'late shutdown exit',
      stderr: '',
      policyBlocked: false,
      session_id: null,
      usage: null,
      worktree: null,
      usedExecFallback: false,
    });
    const job1Final = await reuseManager.waitJob(job1Start.job_id, 1);
    assert.equal(job1Final.status, 'timed_out');

    const job2Final = await reuseManager.startAndWait({
      ...validateExecInput({ cwd: workDir, mode: 'read-only', prompt: 'post-shutdown', wait_sec: 1 }, baseEnv),
      max_runtime_sec: 0.02,
    });
    assert.equal(job2Final.status, 'timed_out');
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('two-tier profile resolution, env overrides, raw model precedence, and resume preservation', () => {
  const workDir = makeTempDir('cb-profile-');
  try {
    const defaultCfg = getProfileConfig({});
    assert.equal(defaultCfg.defaultProfile, 'fast');
    assert.equal(defaultCfg.fast.model, DEFAULT_FAST_MODEL);
    assert.equal(defaultCfg.fast.reasoning_effort, DEFAULT_FAST_EFFORT);
    assert.equal(defaultCfg.deep.model, DEFAULT_DEEP_MODEL);
    assert.equal(defaultCfg.deep.reasoning_effort, DEFAULT_DEEP_EFFORT);

    assert.throws(
      () => getProfileConfig({ CODEX_BRIDGE_DEFAULT_PROFILE: 'turbo' }),
      /Invalid CODEX_BRIDGE_DEFAULT_PROFILE/i
    );

    const deepSpec = validateExecInput({ cwd: workDir, prompt: 'arch critique', profile: 'DEEP' }, {});
    assert.equal(deepSpec.profile, 'deep');
    assert.equal(deepSpec.model, DEFAULT_DEEP_MODEL);
    assert.equal(deepSpec.reasoning_effort, DEFAULT_DEEP_EFFORT);

    const customOverrideSpec = validateExecInput(
      {
        cwd: workDir,
        prompt: 'custom model',
        profile: 'fast',
        model: 'gpt-6.3-preview',
      },
      {}
    );
    assert.equal(customOverrideSpec.profile, 'custom');
    assert.equal(customOverrideSpec.model, 'gpt-6.3-preview');
    assert.equal(customOverrideSpec.reasoning_effort, DEFAULT_FAST_EFFORT);

    const explicitEffortBypassesBadProfileEffort = validateExecInput(
      {
        cwd: workDir,
        prompt: 'custom model explicit effort',
        profile: 'fast',
        model: 'gpt-6.3-preview',
        reasoning_effort: 'medium',
      },
      { CODEX_BRIDGE_FAST_EFFORT: 'not a slug' }
    );
    assert.equal(explicitEffortBypassesBadProfileEffort.profile, 'custom');
    assert.equal(explicitEffortBypassesBadProfileEffort.model, 'gpt-6.3-preview');
    assert.equal(explicitEffortBypassesBadProfileEffort.reasoning_effort, 'medium');

    const envOverrideSpec = validateExecInput(
      { cwd: workDir, prompt: 'env defaults' },
      {
        CODEX_BRIDGE_DEFAULT_PROFILE: 'deep',
        CODEX_BRIDGE_DEEP_MODEL: 'gpt-6.2-astra-custom',
        CODEX_BRIDGE_DEEP_EFFORT: 'xhigh',
      }
    );
    assert.equal(envOverrideSpec.profile, 'deep');
    assert.equal(envOverrideSpec.model, 'gpt-6.2-astra-custom');
    assert.equal(envOverrideSpec.reasoning_effort, 'xhigh');

    const legacyEnvSpec = validateExecInput(
      { cwd: workDir, prompt: 'legacy env' },
      { CODEX_BRIDGE_MODEL: 'gpt-6.1-sol' }
    );
    assert.equal(legacyEnvSpec.profile, 'custom');
    assert.equal(legacyEnvSpec.model, 'gpt-6.1-sol');
    assert.equal(legacyEnvSpec.reasoning_effort, null);

    assert.throws(
      () => validateExecInput({ cwd: workDir, prompt: 'bad', profile: 'turbo' }, {}),
      /Invalid "profile"/i
    );

    // Resume tracked session preserves saved deep profile/model/effort unless overridden
    const trackedResume = validateExecInput(
      { cwd: workDir, prompt: 'follow up', session_id: '11111111-2222-4333-8444-555555555555' },
      {},
      {
        resumedSession: {
          session_id: '11111111-2222-4333-8444-555555555555',
          profile: 'deep',
          model: 'gpt-6.2-astra',
          reasoning_effort: 'xhigh',
        },
      }
    );
    assert.equal(trackedResume.profile, 'deep');
    assert.equal(trackedResume.model, 'gpt-6.2-astra');
    assert.equal(trackedResume.reasoning_effort, 'xhigh');

    // Resume legacy tracked session with saved effort but null model preserves effort without forcing -m
    const legacyTrackedEffortResume = validateExecInput(
      { cwd: workDir, prompt: 'legacy follow up', session_id: '11111111-2222-4333-8444-555555555555' },
      {},
      {
        resumedSession: {
          session_id: '11111111-2222-4333-8444-555555555555',
          profile: null,
          model: null,
          reasoning_effort: 'xhigh',
        },
      }
    );
    assert.equal(legacyTrackedEffortResume.profile, 'inherited');
    assert.equal(legacyTrackedEffortResume.model, null);
    assert.equal(legacyTrackedEffortResume.reasoning_effort, 'xhigh');

    // Resume untracked session without profile/model omits -m (profile: 'inherited', model: null)
    const untrackedResume = validateExecInput(
      { cwd: workDir, prompt: 'personal follow up', session_id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' },
      {},
      { resumedSession: null }
    );
    assert.equal(untrackedResume.profile, 'inherited');
    assert.equal(untrackedResume.model, null);
    const untrackedArgs = buildCodexExecArgs(untrackedResume, 'C:\\tmp\\out.txt');
    assert.ok(!untrackedArgs.includes('-m'));

    // Win-Win peer handoff framing
    const execPrompt = composeExecPrompt({ prompt: 'Refactor module', mode: 'workspace-write' });
    assert.match(execPrompt, /peer engineer/i);
    assert.match(execPrompt, /trade-offs or edge cases/i);

    const reviewPrompt = composeCustomTargetReviewPrompt({
      uncommitted: true,
      prompt: 'Check concurrency',
    });
    assert.match(reviewPrompt, /independent senior peer/i);
    assert.match(reviewPrompt, /challenge risky assumptions/i);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('detectQuotaLimitWarning & JobManager flag failed quota-limited runs without false-positiving on completed runs', async () => {
  assert.match(
    detectQuotaLimitWarning('ERROR: 429 Too Many Requests: usage limit reached', '') || '',
    /quota or rate limit/i
  );
  assert.equal(detectQuotaLimitWarning('SyntaxError: unexpected token', ''), null);

  const workDir = makeTempDir('cb-quota-');
  try {
    const baseEnv = {
      ...process.env,
      CODEX_BRIDGE_TEST_MODE: '1',
      CODEX_BRIDGE_BIN: process.execPath,
    };

    const failManager = new JobManager({
      sessionStore: { recordSession: () => {} },
      env: baseEnv,
      startRun: () => ({
        pid: 400001,
        getProgress: () => ({ events_count: 1, last_event: 'error' }),
        cancel: async () => ({ ok: true }),
        donePromise: Promise.resolve({
          exitCode: 1,
          signal: null,
          spawnError: null,
          output: '',
          stderr: 'OpenAI API error: rate limit exceeded (429)',
          policyBlocked: false,
          session_id: null,
          usage: null,
          worktree: null,
          usedExecFallback: false,
        }),
      }),
    });
    const failedRes = await failManager.startAndWait(
      validateExecInput({ cwd: workDir, prompt: 'test quota fail' }, {})
    );
    assert.equal(failedRes.status, 'failed');
    assert.equal(failedRes.quota_limited, true);
    assert.ok(Array.isArray(failedRes.warnings));
    assert.match(failedRes.warnings[0], /continue solo in Antigravity/i);

    const okManager = new JobManager({
      sessionStore: { recordSession: () => {} },
      env: baseEnv,
      startRun: () => ({
        pid: 400002,
        getProgress: () => ({ events_count: 1, last_event: 'turn.completed' }),
        cancel: async () => ({ ok: true }),
        donePromise: Promise.resolve({
          exitCode: 0,
          signal: null,
          spawnError: null,
          output: 'Reviewed HTTP 429 rate limit middleware cleanly.',
          stderr: '',
          policyBlocked: false,
          session_id: null,
          usage: null,
          worktree: null,
          usedExecFallback: false,
        }),
      }),
    });
    const okRes = await okManager.startAndWait(
      validateExecInput({ cwd: workDir, prompt: 'review 429 handler' }, {})
    );
    assert.equal(okRes.status, 'completed');
    assert.equal(okRes.quota_limited, undefined);
    assert.equal(okRes.warnings, undefined);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('v0.3 orchestrator config, inherit sentinel, read-only default, and top-level TOML parser', () => {
  const tmpDir = makeTempDir('cb-orch-');
  try {
    const codexHome = path.join(tmpDir, 'codex-home');
    fs.mkdirSync(codexHome, { recursive: true });
    fs.writeFileSync(
      path.join(codexHome, 'config.toml'),
      [
        'model = "gpt-6.2-sol" # inline comment',
        'model_reasoning_effort = "medium"',
        '',
        "[projects.'C:\\\\tmp']",
        'model = "wrong-nested-model"',
        'model_reasoning_effort = "ultra"',
      ].join('\n'),
      'utf8'
    );
    fs.writeFileSync(
      path.join(codexHome, 'models_cache.json'),
      JSON.stringify({
        models: [
          {
            slug: 'gpt-6.2-sol',
            display_name: 'GPT-6.2 Sol',
            supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }],
          },
        ],
      }),
      'utf8'
    );

    const parsedToml = readTopLevelCodexConfigToml(fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8'));
    assert.equal(parsedToml.model, 'gpt-6.2-sol');
    assert.equal(parsedToml.model_reasoning_effort, 'medium');

    const env = {
      CODEX_HOME: codexHome,
      CODEX_BRIDGE_CONFIG_PATH: path.join(tmpDir, 'config.json'),
    };
    const catalog = readCodexCatalog(env);
    assert.equal(catalog.toml_defaults.model, 'gpt-6.2-sol');
    assert.equal(catalog.models.length, 1);
    assert.equal(catalog.models[0].supported_reasoning_levels[1].effort, 'high');

    const saved = saveOrchestratorConfig(
      {
        mode: 'codex-offload',
        default_profile: 'deep',
        profiles: {
          deep: { model: '', reasoning_effort: 'inherit' },
        },
      },
      env
    );
    assert.equal(saved.mode, 'codex-offload');
    assert.equal(saved.profiles.deep.model, 'inherit');
    assert.equal(saved.profiles.deep.reasoning_effort, 'inherit');

    const reloaded = loadOrchestratorConfig(env);
    assert.equal(reloaded.hasUserConfig, true);
    assert.equal(reloaded.config.mode, 'codex-offload');

    const workDir = path.join(tmpDir, 'work');
    fs.mkdirSync(workDir);
    const spec = validateExecInput({ cwd: workDir, prompt: 'inherit check' }, env);
    assert.equal(spec.mode, 'read-only');
    assert.equal(spec.profile, 'deep');
    assert.equal(spec.model, null);
    assert.equal(spec.reasoning_effort, null);
    const args = buildCodexExecArgs(spec, path.join(tmpDir, 'out.txt'));
    assert.equal(args.includes('-m'), false);
    assert.equal(args.some((a) => a.startsWith('model_reasoning_effort=')), false);

    const resetCfg = resetOrchestratorConfig(env);
    assert.equal(resetCfg.mode, 'peer');
    assert.equal(resetCfg.profiles.deep.model, DEFAULT_DEEP_MODEL);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v0.3 codex-usage normalizes resetsAt, strips PII, supports mock/app-server, and invalidates on auth switch', async () => {
  const tmpDir = makeTempDir('cb-usage-');
  try {
    const codexHome = path.join(tmpDir, 'codex-home');
    fs.mkdirSync(codexHome, { recursive: true });
    const authPath = path.join(codexHome, 'auth.json');
    fs.writeFileSync(authPath, '{"token":"acc-1"}', 'utf8');

    const mockPath = path.join(tmpDir, 'usage-mock.json');
    fs.writeFileSync(
      mockPath,
      JSON.stringify({
        accountId: 'secret-account-xyz',
        ordinaryUsageAllowed: true,
        rateLimitsByLimitId: {
          codex: {
            planType: 'plus',
            primary: { usedPercent: 30, windowDurationMins: 300, resetsAt: 1796730055 },
            secondary: { usedPercent: 10, windowDurationMins: 10080, resetsAt: 1797316855 },
            credits: { hasCredits: false, unlimited: false, balance: null },
          },
        },
        rateLimitResetCredits: {
          availableCount: 1,
          credits: [
            {
              id: 'secret-credit-1',
              status: 'available',
              expiresAt: 1798265155,
              title: 'Full reset',
              description: 'Read-only check',
            },
          ],
        },
      }),
      'utf8'
    );

    const directNorm = normalizeUsageSnapshot(JSON.parse(fs.readFileSync(mockPath, 'utf8')), {
      authFingerprint: '100:17',
      nowMs: 123456,
    });
    assert.equal(directNorm.five_hour.remaining_percent, 70);
    assert.equal(directNorm.five_hour.resets_at_ms, 1796730055 * 1000);
    assert.equal(directNorm.reset_credits.available_count, 1);
    assert.equal('accountId' in directNorm, false);
    assert.equal('id' in directNorm.reset_credits.available[0], false);

    const statePath = path.join(tmpDir, 'runtime-state.json');
    const mockEnv = {
      CODEX_HOME: codexHome,
      CODEX_BRIDGE_STATE_PATH: statePath,
      CODEX_BRIDGE_USAGE_MOCK_FILE: mockPath,
      CODEX_BRIDGE_TEST_MODE: '1',
    };
    invalidateUsageCache();
    const mockSnap = await readCodexUsage({ env: mockEnv });
    assert.equal(mockSnap.five_hour.remaining_percent, 70);
    assert.equal(readRuntimeState(mockEnv).quota_snapshot.five_hour.remaining_percent, 70);

    // Live JSON-RPC via fake-codex app-server
    const liveEnv = {
      ...process.env,
      CODEX_HOME: codexHome,
      CODEX_BRIDGE_STATE_PATH: statePath,
      CODEX_BRIDGE_TEST_MODE: '1',
      CODEX_BRIDGE_BIN: process.execPath,
      CODEX_BRIDGE_BIN_ARGS_PREFIX: JSON.stringify([FAKE_CODEX_PATH]),
      FAKE_CODEX_USAGE_JSON: JSON.stringify({
        ordinaryUsageAllowed: true,
        accountId: 'live-secret',
        rateLimitsByLimitId: {
          codex: {
            planType: 'team',
            primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1796730055 },
            secondary: { usedPercent: 5, windowDurationMins: 10080, resetsAt: 1797316855 },
            credits: { hasCredits: false, unlimited: false, balance: null },
          },
        },
      }),
    };
    invalidateUsageCache();
    const liveSnap1 = await readCodexUsage({ env: liveEnv, forceRefresh: true });
    assert.equal(liveSnap1.five_hour.remaining_percent, 88);

    // Switch auth.json -> fingerprint changes -> cache invalidates and refreshes
    fs.writeFileSync(authPath, '{"token":"acc-2-different-length"}', 'utf8');
    liveEnv.FAKE_CODEX_USAGE_JSON = JSON.stringify({
      ordinaryUsageAllowed: true,
      rateLimitsByLimitId: {
        codex: {
          planType: 'pro',
          primary: { usedPercent: 5, windowDurationMins: 300, resetsAt: 1796730055 },
          secondary: { usedPercent: 2, windowDurationMins: 10080, resetsAt: 1797316855 },
          credits: { hasCredits: true, unlimited: false, balance: '10' },
        },
      },
    });
    const liveSnap2 = await readCodexUsage({ env: liveEnv });
    assert.equal(liveSnap2.five_hour.remaining_percent, 95);
    assert.equal(liveSnap2.credits.has_credits, true);
  } finally {
    invalidateUsageCache();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v0.3 Pre-flight Quota Guard blocks cleanly, honors extra credits, and clears on auth switch', async () => {
  const tmpDir = makeTempDir('cb-guard-');
  try {
    const codexHome = path.join(tmpDir, 'codex-home');
    const workDir = path.join(tmpDir, 'work');
    fs.mkdirSync(codexHome, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });
    const authPath = path.join(codexHome, 'auth.json');
    fs.writeFileSync(authPath, '{"token":"acc-a"}', 'utf8');

    const env = {
      ...process.env,
      CODEX_HOME: codexHome,
      CODEX_BRIDGE_TEST_MODE: '1',
      CODEX_BRIDGE_CONFIG_PATH: path.join(tmpDir, 'config.json'),
      CODEX_BRIDGE_STATE_PATH: path.join(tmpDir, 'runtime-state.json'),
      CODEX_BRIDGE_BIN: process.execPath,
    };

    const fp1 = getAuthFingerprint(env);
    // Credits active -> 0% five_hour must NOT false-positive block
    const creditsGuard = evaluateQuotaGuard({
      config: loadOrchestratorConfig(env).config,
      authFingerprint: fp1,
      nowMs: 1_000_000,
      runtimeState: {
        auth_fingerprint: fp1,
        last_quota_hit: null,
        quota_snapshot: {
          fetched_at_ms: 995_000,
          auth_fingerprint: fp1,
          ordinary_usage_allowed: true,
          spend_control_reached: false,
          credits: { has_credits: true, unlimited: false, balance: '5' },
          five_hour: { remaining_percent: 0, resets_at_ms: 2_000_000 },
          weekly: { remaining_percent: 0, resets_at_ms: 5_000_000 },
        },
      },
    });
    assert.equal(creditsGuard.blocked, false);

    // No extra credits + low five_hour -> blocks immediately at 0ms
    let spawnCount = 0;
    const store = new SessionStore(path.join(tmpDir, 'sessions.json'));
    const manager = new JobManager({
      sessionStore: store,
      env,
      startRun: () => {
        spawnCount += 1;
        return {
          pid: 500001,
          getProgress: () => ({ events_count: 1, last_event: 'error' }),
          cancel: async () => ({ ok: true }),
          donePromise: Promise.resolve({
            exitCode: 1,
            signal: null,
            spawnError: null,
            output: '',
            stderr: 'ERROR: 429 Too Many Requests: usage limit reached',
            policyBlocked: false,
            session_id: '11111111-2222-4333-8444-555555555555',
            usage: null,
            worktree: null,
            usedExecFallback: false,
          }),
        };
      },
    });

    const firstHit = await manager.startAndWait(
      validateExecInput({ cwd: workDir, prompt: 'hit limit' }, env)
    );
    assert.equal(firstHit.status, 'failed');
    assert.equal(firstHit.quota_limited, true);
    assert.equal(spawnCount, 1);

    // Second call must be blocked by 0ms Pre-flight Guard without spawning Codex
    const blockedCall = await manager.startAndWait(
      validateExecInput({ cwd: workDir, prompt: 'should guard block' }, env)
    );
    assert.equal(blockedCall.status, 'failed');
    assert.equal(blockedCall.quota_limited, true);
    assert.equal(blockedCall.quota_guard_blocked, true);
    assert.equal(spawnCount, 1);

    // bypass_quota_guard=true skips guard
    await manager.startAndWait(
      validateExecInput({ cwd: workDir, prompt: 'bypass', bypass_quota_guard: true }, env)
    );
    assert.equal(spawnCount, 2);

    // Switch auth.json manually -> latch clears automatically and resume auth-mismatch warns cleanly
    fs.writeFileSync(authPath, '{"token":"acc-b-longer-secret"}', 'utf8');
    store.recordSession({
      session_id: '11111111-2222-4333-8444-555555555555',
      cwd: workDir,
      mode: 'read-only',
      profile: 'fast',
      model: 'gpt-6.2-sol',
      auth_fingerprint: fp1,
      summary: 'old acc session',
    });

    const authMismatchManager = new JobManager({
      sessionStore: store,
      env,
      startRun: () => {
        spawnCount += 1;
        return {
          pid: 500002,
          getProgress: () => ({ events_count: 1, last_event: 'error' }),
          cancel: async () => ({ ok: true }),
          donePromise: Promise.resolve({
            exitCode: 1,
            signal: null,
            spawnError: null,
            output: '',
            stderr: '401 unauthorized: thread not found',
            policyBlocked: false,
            session_id: '11111111-2222-4333-8444-555555555555',
            usage: null,
            worktree: null,
            usedExecFallback: false,
          }),
        };
      },
    });
    const resumeAfterSwitch = await authMismatchManager.startAndWait(
      validateExecInput(
        {
          cwd: workDir,
          prompt: 'resume old acc',
          session_id: '11111111-2222-4333-8444-555555555555',
        },
        env
      )
    );
    assert.equal(spawnCount, 3);
    assert.equal(resumeAfterSwitch.quota_guard_blocked, undefined);
    assert.ok(resumeAfterSwitch.warnings.some((w) => /account switch/i.test(w)));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v0.3 PreInvocation hook gates on invocationNum, stays silent on defaults, dedupes, and surfaces recovery', () => {
  const tmpDir = makeTempDir('cb-hook-');
  try {
    const codexHome = path.join(tmpDir, 'codex-home');
    const artifactDir = path.join(tmpDir, 'artifacts');
    fs.mkdirSync(codexHome, { recursive: true });
    fs.mkdirSync(artifactDir, { recursive: true });
    const authPath = path.join(codexHome, 'auth.json');
    fs.writeFileSync(authPath, '{"token":"acc-1"}', 'utf8');

    const env = {
      CODEX_HOME: codexHome,
      CODEX_BRIDGE_CONFIG_PATH: path.join(tmpDir, 'config.json'),
      CODEX_BRIDGE_STATE_PATH: path.join(tmpDir, 'runtime-state.json'),
    };

    // 1. Default state on invocationNum=0 stays silent `{}` and creates scratch sig
    const resDefault = runSyncHook(
      { conversationId: 'conv-1', invocationNum: 0, artifactDirectoryPath: artifactDir },
      env
    );
    assert.deepEqual(resDefault, {});
    assert.ok(fs.existsSync(path.join(artifactDir, 'scratch', 'codex-bridge-sync.sig')));

    // 2. Change mode -> invocationNum > 0 still exits immediately with `{}`
    saveOrchestratorConfig({ mode: 'codex-offload' }, env);
    const resInv1 = runSyncHook(
      { conversationId: 'conv-1', invocationNum: 1, artifactDirectoryPath: artifactDir },
      env
    );
    assert.deepEqual(resInv1, {});

    // 3. invocationNum=0 injects strict protojson systemMessage on mode change
    const resChanged = runSyncHook(
      { conversationId: 'conv-1', invocationNum: 0, artifactDirectoryPath: artifactDir },
      env
    );
    assert.ok(Array.isArray(resChanged.injectSteps));
    const msg1 = resChanged.injectSteps[0].systemMessage.systemMessage;
    assert.match(msg1, /\[codex-bridge state\] mode=codex-offload/);
    assert.match(msg1, /Latest explicit user action/i);

    // 4. Repeat with unchanged state -> dedupes to `{}`
    const resDedupe = runSyncHook(
      { conversationId: 'conv-1', invocationNum: 0, artifactDirectoryPath: artifactDir },
      env
    );
    assert.deepEqual(resDedupe, {});

    // 5. Quota hit -> injects quota alert; then auth switch -> injects quota recovery
    const fp1 = getAuthFingerprint(env);
    writeRuntimeState(
      {
        auth_fingerprint: fp1,
        last_quota_hit: { at: new Date().toISOString(), auth_fingerprint: fp1, resets_at_ms: null },
        quota_snapshot: null,
      },
      env
    );
    const resLimited = runSyncHook(
      { conversationId: 'conv-1', invocationNum: 0, artifactDirectoryPath: artifactDir },
      env
    );
    assert.match(resLimited.injectSteps[0].systemMessage.systemMessage, /quota=limited/);

    fs.writeFileSync(authPath, '{"token":"acc-2-switched"}', 'utf8');
    syncAuthFingerprint(env);
    const resRecovered = runSyncHook(
      { conversationId: 'conv-1', invocationNum: 0, artifactDirectoryPath: artifactDir },
      env
    );
    assert.match(resRecovered.injectSteps[0].systemMessage.systemMessage, /Quota Recovered/i);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

function makeFakeJwtAuth(email, accountId, sub = 'user-sub-1', extra = 'tok') {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const idPayload = Buffer.from(
    JSON.stringify({
      email,
      sub,
      'https://api.openai.com/auth': { chatgpt_account_id: accountId },
    })
  ).toString('base64url');
  const accessPayload = Buffer.from(
    JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 })
  ).toString('base64url');
  return JSON.stringify({
    tokens: {
      id_token: `${header}.${idPayload}.sig`,
      access_token: `${header}.${accessPayload}.${extra}`,
      refresh_token: `refresh_${extra}`,
    },
  });
}

test('v0.4 workflow presets, Peer 2a/2b, formatWorkflowLine, and PreInvocation Flow injection', () => {
  const tmpDir = makeTempDir('cb-flow-');
  try {
    const codexHome = path.join(tmpDir, 'codex-home');
    const artifactDir = path.join(tmpDir, 'artifacts');
    fs.mkdirSync(codexHome, { recursive: true });
    fs.mkdirSync(artifactDir, { recursive: true });
    fs.writeFileSync(
      path.join(codexHome, 'auth.json'),
      makeFakeJwtAuth('alice@example.com', 'acct-111'),
      'utf8'
    );

    const env = {
      CODEX_HOME: codexHome,
      CODEX_BRIDGE_CONFIG_PATH: path.join(tmpDir, 'config.json'),
      CODEX_BRIDGE_STATE_PATH: path.join(tmpDir, 'runtime-state.json'),
    };

    const def = loadOrchestratorConfig(env).config;
    assert.equal(def.mode, 'peer');
    assert.deepEqual(def.workflow, { design: 'auto', code: 'agy', verify: 'auto' });
    assert.match(formatWorkflowLine(def.workflow), /Design\[Auto\(AGY decides\)\].*Verify\[Auto\(AGY decides\)\]/);

    const agySoloCfg = saveOrchestratorConfig({ mode: 'agy-only' }, env);
    assert.deepEqual(agySoloCfg.workflow, MODE_DEFAULT_WORKFLOWS['agy-only']);

    const offloadCfg = saveOrchestratorConfig({ mode: 'codex-offload' }, env);
    assert.deepEqual(offloadCfg.workflow, MODE_DEFAULT_WORKFLOWS['codex-offload']);

    const peer2b = saveOrchestratorConfig({ mode: 'peer', workflow: PEER_FLOW_PRESETS['2b'] }, env);
    assert.equal(peer2b.workflow.code, 'split_sol');
    assert.equal(peer2b.workflow.verify, 'tests_plus_review_deep');
    assert.match(formatWorkflowLine(peer2b.workflow), /AGY\+Sol\(fast\) split/);

    const hookRes = runSyncHook(
      { conversationId: 'flow-conv', invocationNum: 0, artifactDirectoryPath: artifactDir },
      env
    );
    assert.match(
      hookRes.injectSteps[0].systemMessage.systemMessage,
      /Flow: Design\[AGY\+Astra\(deep\)\] -> Code\[AGY\+Sol\(fast\) split\] -> Verify\[Tests\+CodexReview\(deep\)\]/
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v0.4 account-vault init, sanitized status, fail-closed blocker scan, switch, journal & mismatch guards', async () => {
  const tmpDir = makeTempDir('cb-vault-');
  try {
    const codexHome = path.join(tmpDir, 'codex-home');
    const vaultDir = path.join(tmpDir, 'vault');
    fs.mkdirSync(codexHome, { recursive: true });
    const seatAuth = path.join(codexHome, 'auth.json');
    const acc1Auth = makeFakeJwtAuth('alice@company.com', 'acct-aaa', 'sub-a', 'tok1');
    const acc2Auth = makeFakeJwtAuth('bob@company.com', 'acct-bbb', 'sub-b', 'tok2');
    fs.writeFileSync(seatAuth, acc1Auth, 'utf8');

    const env = {
      CODEX_HOME: codexHome,
      CODEX_BRIDGE_AUTH_VAULT: vaultDir,
      CODEX_BRIDGE_CONFIG_PATH: path.join(tmpDir, 'config.json'),
      CODEX_BRIDGE_STATE_PATH: path.join(tmpDir, 'runtime-state.json'),
    };

    const cleanExecWin = (_bin, _args, _opts, cb) =>
      cb(null, JSON.stringify({ ok: true, items: [] }), '');
    const initialized = await initVault({ env, slotName: 'acc1' });
    assert.equal(initialized.initialized, true);
    assert.equal(initialized.active_slot, 'acc1');
    assert.equal(initialized.slots[0].email_prefix, 'alice');

    // Add acc2 slot to vault + verify no secret leakage
    fs.writeFileSync(path.join(vaultDir, 'auth.acc2.json'), acc2Auth, 'utf8');
    const status = getVaultStatus({ env });
    assert.deepEqual(status.slots.map((s) => s.slot), ['acc1', 'acc2']);
    const serialized = JSON.stringify(status);
    assert.equal(serialized.includes('alice@company.com'), false);
    assert.equal(serialized.includes('acct-aaa'), false);
    assert.equal(serialized.includes('refresh_tok1'), false);

    // Argv classifier & fail-closed process scan (including `-- app-server` & CIM ok=false)
    assert.equal(classifyCodexArgv('"C:\\bin\\codex.exe" app-server --listen stdio://').safeExempt, true);
    assert.equal(classifyCodexArgv('codex exec-server').safeExempt, true);
    assert.equal(classifyCodexArgv('codex daemon').safeExempt, true);
    assert.equal(classifyCodexArgv('codex exec -- -').safeExempt, false);
    assert.equal(classifyCodexArgv('codex -- app-server').safeExempt, false);
    assert.equal(classifyCodexArgv('codex "secret prompt text"').kind, 'interactive');
    assert.equal(classifyCodexArgv('').safeExempt, false);

    const winBlocked = await scanCodexBlockers({
      env,
      platform: 'win32',
      powershellBin: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
      execFileFn: (_b, _a, _o, cb) =>
        cb(
          null,
          JSON.stringify({
            ok: true,
            items: [
              { ProcessId: 101, CommandLine: '"C:\\codex.exe" app-server --listen stdio://' },
              { ProcessId: 202, CommandLine: '"C:\\codex.exe" exec -' },
            ],
          }),
          ''
        ),
    });
    assert.equal(winBlocked.blocked, true);
    assert.equal(winBlocked.blockers.length, 1);
    assert.equal(winBlocked.blockers[0].pid, 202);

    const winCimFailed = await scanCodexBlockers({
      env,
      platform: 'win32',
      powershellBin: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
      execFileFn: (_b, _a, _o, cb) =>
        cb(null, JSON.stringify({ ok: false, error: 'CIM service stopped' }), ''),
    });
    assert.equal(winCimFailed.blocked, true);
    assert.match(winCimFailed.scan_error, /scan failed/i);

    const winMissingCmd = await scanCodexBlockers({
      env,
      platform: 'win32',
      powershellBin: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
      execFileFn: (_b, _a, _o, cb) =>
        cb(null, JSON.stringify({ ok: true, items: [{ ProcessId: 303, CommandLine: null }] }), ''),
    });
    assert.equal(winMissingCmd.blocked, true);
    assert.equal(winMissingCmd.blockers[0].kind, 'unknown_command_line');

    const posixClean = await scanCodexBlockers({
      env,
      platform: 'linux',
      execFileFn: (_b, _a, _o, cb) =>
        cb(null, '  555 codex           /usr/local/bin/codex app-server --stdio\n  556 node            node mcp-server.mjs\n', ''),
    });
    assert.equal(posixClean.blocked, false);

    const posixBlocked = await scanCodexBlockers({
      env,
      platform: 'linux',
      execFileFn: (_b, _a, _o, cb) => cb(null, '  777 codex           codex\n', ''),
    });
    assert.equal(posixBlocked.blocked, true);

    const busyJobManager = { listJobs: () => [{ job_id: 'j1', status: 'running' }] };
    const jobBlocked = await dryRunSwitch({
      env,
      targetSlot: 'acc2',
      jobManager: busyJobManager,
      platform: 'win32',
      powershellBin: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
      execFileFn: cleanExecWin,
    });
    assert.equal(jobBlocked.can_switch, false);

    // Dry-run & stale generation rejection
    const preview = await dryRunSwitch({
      env,
      targetSlot: 'acc2',
      platform: 'win32',
      powershellBin: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
      execFileFn: cleanExecWin,
    });
    assert.equal(preview.can_switch, true);
    await assert.rejects(
      () =>
        switchAccount({
          env,
          targetSlot: 'acc2',
          expectedGeneration: 'stale-gen',
          platform: 'win32',
          powershellBin: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
          execFileFn: cleanExecWin,
        }),
      /changed since dry-run/i
    );

    // Set quota latch on acc1 -> switch to acc2 clears latch
    writeRuntimeState(
      {
        auth_fingerprint: `${Math.trunc(fs.statSync(seatAuth).mtimeMs)}:${fs.statSync(seatAuth).size}`,
        last_quota_hit: { at: new Date().toISOString(), resets_at_ms: null },
        quota_snapshot: {
          fetched_at_ms: Date.now(),
          plan_type: 'team',
          five_hour: { remaining_percent: 40, resets_at_ms: Date.now() + 3600_000 },
          weekly: { remaining_percent: 80, resets_at_ms: Date.now() + 86400_000 },
        },
      },
      env
    );

    const switched = await switchAccount({
      env,
      targetSlot: 'acc2',
      expectedGeneration: preview.generation,
      platform: 'win32',
      powershellBin: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
      execFileFn: cleanExecWin,
    });
    assert.equal(switched.switched, true);
    assert.equal(switched.from_slot, 'acc1');
    assert.equal(switched.to_slot, 'acc2');
    assert.equal(switched.vault.active_slot, 'acc2');
    assert.equal(switched.vault.seat_email_prefix, 'bob');
    assert.equal(readRuntimeState(env).last_quota_hit, null);

    // Seat identity mismatch (external login overwrote seat without marker update) -> blocks switch!
    fs.writeFileSync(seatAuth, makeFakeJwtAuth('charlie@company.com', 'acct-ccc', 'sub-c', 'tok3'), 'utf8');
    const mismatchStatus = getVaultStatus({ env });
    assert.equal(mismatchStatus.seat_identity_mismatch, true);
    const mismatchPreview = await dryRunSwitch({
      env,
      targetSlot: 'acc1',
      platform: 'win32',
      powershellBin: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
      execFileFn: cleanExecWin,
    });
    assert.equal(mismatchPreview.can_switch, false);

    // Duplicate identity slot detection blocks switching
    fs.writeFileSync(path.join(vaultDir, 'auth.acc_dup.json'), acc1Auth, 'utf8');
    const dupStatus = getVaultStatus({ env });
    assert.ok(dupStatus.duplicate_identity_slots.includes('acc1'));
    assert.ok(dupStatus.duplicate_identity_slots.includes('acc_dup'));
    const dupDry = await dryRunSwitch({
      env,
      targetSlot: 'acc1',
      platform: 'win32',
      powershellBin: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
      execFileFn: cleanExecWin,
    });
    assert.equal(dupDry.can_switch, false);
    fs.rmSync(path.join(vaultDir, 'auth.acc_dup.json'), { force: true });

    // Real journal recovery tests: seat_writing with seat=source rolls back; seat_written with seat=target completes marker
    const seatInfoNow = getVaultStatus({ env });
    assert.equal(seatInfoNow.active_slot, 'acc2');
    const journalPath = path.join(vaultDir, '.switch-journal.json');
    fs.writeFileSync(seatAuth, acc2Auth, 'utf8');
    fs.writeFileSync(path.join(codexHome, 'seat-account.txt'), 'acc2', 'utf8');
    const acc2Digest = JSON.parse(
      JSON.stringify(
        (await import('../src/config.mjs')).inspectAuthBuffer(Buffer.from(acc2Auth))
      )
    ).identity_digest;
    const acc1Digest = (await import('../src/config.mjs')).inspectAuthBuffer(Buffer.from(acc1Auth)).identity_digest;

    fs.writeFileSync(
      journalPath,
      JSON.stringify({
        version: 1,
        stage: 'seat_writing',
        source_slot: 'acc2',
        target_slot: 'acc1',
        source_digest: acc2Digest,
        target_digest: acc1Digest,
      }),
      'utf8'
    );
    const rolledBack = await recoverVault({
      env,
      platform: 'win32',
      powershellBin: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
      execFileFn: cleanExecWin,
    });
    assert.equal(rolledBack.recovered, 'rolled_back_to_source');
    assert.equal(rolledBack.vault.active_slot, 'acc2');
    assert.equal(fs.existsSync(journalPath), false);

    // Crash after seat replaced with acc1 while marker still says acc2 -> recoverVault completes marker to acc1
    fs.writeFileSync(seatAuth, acc1Auth, 'utf8');
    fs.writeFileSync(
      journalPath,
      JSON.stringify({
        version: 1,
        stage: 'seat_written',
        source_slot: 'acc2',
        target_slot: 'acc1',
        source_digest: acc2Digest,
        target_digest: acc1Digest,
      }),
      'utf8'
    );
    const completedMarker = await recoverVault({
      env,
      platform: 'win32',
      powershellBin: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
      execFileFn: cleanExecWin,
    });
    assert.equal(completedMarker.recovered, 'completed_target_marker');
    assert.equal(completedMarker.vault.active_slot, 'acc1');
    assert.equal(fs.existsSync(journalPath), false);

    // Stale lock recovery + active lock rejection
    const previewBack = await dryRunSwitch({
      env,
      targetSlot: 'acc2',
      platform: 'win32',
      powershellBin: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
      execFileFn: cleanExecWin,
    });
    assert.equal(previewBack.can_switch, true);
    const lockPath = path.join(vaultDir, '.vault.lock');
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 999999, created_at_ms: Date.now() }), 'utf8');
    await assert.rejects(
      () =>
        switchAccount({
          env,
          targetSlot: 'acc2',
          expectedGeneration: previewBack.generation,
          platform: 'win32',
          powershellBin: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
          execFileFn: cleanExecWin,
        }),
      /locked by another operation/i
    );
    fs.writeFileSync(
      lockPath,
      JSON.stringify({ pid: 999999, created_at_ms: Date.now() - 120_000 }),
      'utf8'
    );
    const recoveredLock = await recoverVault({
      env,
      platform: 'win32',
      powershellBin: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
      execFileFn: cleanExecWin,
    });
    assert.equal(recoveredLock.recovered, 'clean');
    assert.equal(fs.existsSync(lockPath), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v0.4 codex-usage preserves same-account JWT refresh latch, discards mid-probe switch/logout, and fails open on unwritable state', async () => {
  const tmpDir = makeTempDir('cb-usage-race-');
  try {
    const codexHome = path.join(tmpDir, 'codex-home');
    fs.mkdirSync(codexHome, { recursive: true });
    const authPath = path.join(codexHome, 'auth.json');
    fs.writeFileSync(authPath, makeFakeJwtAuth('alice@co.com', 'acct-1', 'sub-1', 'v1'), 'utf8');

    const env = {
      ...process.env,
      CODEX_HOME: codexHome,
      CODEX_BRIDGE_STATE_PATH: path.join(tmpDir, 'runtime-state.json'),
      CODEX_BRIDGE_TEST_MODE: '1',
      CODEX_BRIDGE_BIN: process.execPath,
      CODEX_BRIDGE_BIN_ARGS_PREFIX: JSON.stringify([FAKE_CODEX_PATH]),
      FAKE_CODEX_APP_SERVER_DELAY_MS: '350',
    };

    const sync1 = syncAuthFingerprint(env);
    writeRuntimeState(
      {
        ...sync1.state,
        last_quota_hit: { at: new Date().toISOString(), auth_fingerprint: sync1.authFingerprint, resets_at_ms: null },
      },
      env
    );

    // Same account, refreshed token (different mtime/size) -> latch MUST be preserved!
    fs.writeFileSync(authPath, makeFakeJwtAuth('alice@co.com', 'acct-1', 'sub-1', 'v2-refreshed'), 'utf8');
    const syncRefreshed = syncAuthFingerprint(env);
    assert.equal(syncRefreshed.switched, false);
    assert.ok(syncRefreshed.state.last_quota_hit !== null);

    // Real delayed probe + mid-probe account switch -> result MUST be discarded!
    invalidateUsageCache();
    const probePromise = readCodexUsage({ env, forceRefresh: true, timeoutMs: 5000 });
    await new Promise((r) => setTimeout(r, 80));
    fs.writeFileSync(authPath, makeFakeJwtAuth('bob@co.com', 'acct-2', 'sub-2', 'v1'), 'utf8');
    await assert.rejects(() => probePromise, /account changed during usage probe/i);

    // Real delayed probe + mid-probe logout (auth.json deleted) -> result MUST be discarded!
    invalidateUsageCache();
    const probeLogoutPromise = readCodexUsage({ env, forceRefresh: true, timeoutMs: 5000 });
    await new Promise((r) => setTimeout(r, 80));
    fs.rmSync(authPath, { force: true });
    await assert.rejects(() => probeLogoutPromise, /account changed during usage probe/i);

    // Unwritable runtime-state directory -> syncAuthFingerprint fails open cleanly in memory
    const fileAsDir = path.join(tmpDir, 'not-a-dir');
    fs.writeFileSync(fileAsDir, 'blocker', 'utf8');
    const unwritableSync = syncAuthFingerprint({
      CODEX_HOME: codexHome,
      CODEX_BRIDGE_STATE_PATH: path.join(fileAsDir, 'runtime-state.json'),
    });
    assert.equal(unwritableSync.state.auth_fingerprint, 'missing');
  } finally {
    invalidateUsageCache();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

function buildTarRecord(rawPath, contentBuf = Buffer.alloc(0), typeflag = '0') {
  const header = Buffer.alloc(512, 0);
  const nameBytes = Buffer.from(rawPath, 'utf8');
  if (nameBytes.length <= 100) {
    nameBytes.copy(header, 0);
  } else {
    const slash = rawPath.lastIndexOf('/');
    const prefix = slash > 0 ? rawPath.slice(0, slash) : '';
    const base = slash > 0 ? rawPath.slice(slash + 1) : rawPath;
    Buffer.from(base, 'utf8').subarray(0, 100).copy(header, 0);
    Buffer.from(prefix, 'utf8').subarray(0, 155).copy(header, 345);
  }
  Buffer.from('0000644\0', 'ascii').copy(header, 100);
  Buffer.from('0000000\0', 'ascii').copy(header, 108);
  Buffer.from('0000000\0', 'ascii').copy(header, 116);
  const sizeOct = contentBuf.length.toString(8).padStart(11, '0') + '\0';
  Buffer.from(sizeOct, 'ascii').copy(header, 124);
  Buffer.from('00000000000\0', 'ascii').copy(header, 136);
  Buffer.from('        ', 'ascii').copy(header, 148);
  header[156] = typeflag.charCodeAt(0);
  Buffer.from('ustar\0', 'ascii').copy(header, 257);
  Buffer.from('00', 'ascii').copy(header, 263);

  let sum = 0;
  for (let i = 0; i < 512; i += 1) sum += header[i];
  const chk = sum.toString(8).padStart(6, '0') + '\0 ';
  Buffer.from(chk, 'ascii').copy(header, 148);

  const rem = contentBuf.length % 512;
  const pad = rem === 0 ? Buffer.alloc(0) : Buffer.alloc(512 - rem, 0);
  return Buffer.concat([header, contentBuf, pad]);
}

function buildPaxRecord(key, value) {
  const suffix = ` ${key}=${value}\n`;
  let len = Buffer.byteLength(suffix, 'utf8') + String(suffix.length).length;
  while (true) {
    const line = `${len}${suffix}`;
    const byteLen = Buffer.byteLength(line, 'utf8');
    if (byteLen === len) return Buffer.from(line, 'utf8');
    len = byteLen;
  }
}

function makeFakePluginTarGz(version = '0.4.2', extraFiles = {}) {
  const commitSha = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';
  const rootPrefix = 'agy-plugins-main';
  const pluginBase = `${rootPrefix}/plugins/codex-bridge`;
  const files = {
    'plugin.json': JSON.stringify({ name: 'codex-bridge', version }, null, 2),
    'mcp_config.json': JSON.stringify({ mcpServers: { cli: { command: 'node', args: ['src/mcp-server.mjs'] } } }),
    'package.json': JSON.stringify({ name: 'codex-bridge', version }),
    'README.md': `# Codex Bridge ${version}\n`,
    'assets/logo.png': Buffer.from('fake-png-bytes'),
    'hooks.json': JSON.stringify({ 'codex-bridge-sync': { enabled: true, PreInvocation: [] } }),
    'hooks/sync-config.mjs': 'export {};\n',
    'src/mcp-server.mjs': `// v${version}\n`,
    'rules/AGENTS.md': '# Short Rule\n',
    'ui/dist/panel.html': `<!DOCTYPE html><html><body>v${version}</body></html>`,
    'skills/codex-offload/SKILL.md': '# s1\n',
    'skills/codex-off/SKILL.md': '# s2\n',
    'skills/codex-deep/SKILL.md': '# s3\n',
    'skills/codex-mode/SKILL.md': '# s4\n',
    'skills/codex-account/SKILL.md': '# s5\n',
    ...extraFiles,
  };
  const blocks = [
    buildTarRecord('pax_global_header', buildPaxRecord('comment', commitSha), 'g'),
    buildTarRecord(`${rootPrefix}/README.md`, Buffer.from('root'), '0'),
    buildTarRecord(`${pluginBase}/test/ignored.test.mjs`, Buffer.from('ignored test'), '0'),
    buildTarRecord(`${pluginBase}/scripts/ignored.mjs`, Buffer.from('ignored script'), '0'),
    buildTarRecord(`${pluginBase}/ui/src/ignored.ts`, Buffer.from('ignored ui src'), '0'),
  ];
  for (const [rel, body] of Object.entries(files)) {
    const full = `${pluginBase}/${rel}`;
    const buf = Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8');
    if (Buffer.byteLength(full, 'utf8') > 95) {
      blocks.push(buildTarRecord('PaxHeaders.0/file', buildPaxRecord('path', full), 'x'));
      blocks.push(buildTarRecord(`${pluginBase}/longfile`, buf, '0'));
    } else {
      blocks.push(buildTarRecord(full, buf, '0'));
    }
  }
  blocks.push(Buffer.alloc(1024, 0));
  return { gz: zlib.gzipSync(Buffer.concat(blocks)), commitSha };
}

test('v0.4.1 self-updater compareSemver, tar/PAX extraction safety, update check, apply, and rollback', async () => {
  assert.equal(compareSemver('0.4.1', '0.4.1'), 0);
  assert.equal(compareSemver('0.4.2', '0.4.1'), 1);
  assert.equal(compareSemver('0.4.10', '0.4.2'), 1);
  assert.equal(compareSemver('0.4.2-beta.1', '0.4.2'), -1);
  assert.equal(compareSemver('0.4.2-beta.2', '0.4.2-beta.1'), 1);
  assert.equal(compareSemver('04.1.0', '0.4.1'), null);
  assert.equal(compareSemver('0.4.2-01', '0.4.2'), null);
  assert.equal(compareSemver('9007199254740993.0.0', '9007199254740992.0.0'), 1);

  const tmpDir = makeTempDir('cb-updater-');
  let server = null;
  try {
    // 1. Rejection of path traversal, symlinks, node_modules, Win32 reserved names, collisions, malformed PAX
    const traversalTar = zlib.gzipSync(
      Buffer.concat([
        buildTarRecord('agy-plugins-main/plugins/codex-bridge/../evil.txt', Buffer.from('x'), '0'),
        Buffer.alloc(1024, 0),
      ])
    );
    assert.throws(
      () => extractPluginFromTarGz(traversalTar, path.join(tmpDir, 'bad1')),
      /Unsafe tar entry path/i
    );

    const symlinkTar = zlib.gzipSync(
      Buffer.concat([
        buildTarRecord('agy-plugins-main/plugins/codex-bridge/src/link.mjs', Buffer.alloc(0), '2'),
        Buffer.alloc(1024, 0),
      ])
    );
    assert.throws(
      () => extractPluginFromTarGz(symlinkTar, path.join(tmpDir, 'bad2')),
      /Refusing symlink\/hardlink/i
    );

    const nmTar = zlib.gzipSync(
      Buffer.concat([
        buildTarRecord('agy-plugins-main/plugins/codex-bridge/node_modules/pkg/index.js', Buffer.from('x'), '0'),
        Buffer.alloc(1024, 0),
      ])
    );
    assert.throws(
      () => extractPluginFromTarGz(nmTar, path.join(tmpDir, 'bad3')),
      /Disallowed path/i
    );

    const winReservedTar = zlib.gzipSync(
      Buffer.concat([
        buildTarRecord('agy-plugins-main/plugins/codex-bridge/src/CON.mjs', Buffer.from('x'), '0'),
        Buffer.alloc(1024, 0),
      ])
    );
    assert.throws(
      () => extractPluginFromTarGz(winReservedTar, path.join(tmpDir, 'bad4')),
      /reserved device name/i
    );

    const trailingSpaceTar = zlib.gzipSync(
      Buffer.concat([
        buildTarRecord('agy-plugins-main/plugins/codex-bridge/src/dir /file.mjs', Buffer.from('x'), '0'),
        Buffer.alloc(1024, 0),
      ])
    );
    assert.throws(
      () => extractPluginFromTarGz(trailingSpaceTar, path.join(tmpDir, 'bad5')),
      /Disallowed Windows path syntax/i
    );

    const trailingDotTar = zlib.gzipSync(
      Buffer.concat([
        buildTarRecord('agy-plugins-main/plugins/codex-bridge/src/file.mjs.', Buffer.from('x'), '0'),
        Buffer.alloc(1024, 0),
      ])
    );
    assert.throws(
      () => extractPluginFromTarGz(trailingDotTar, path.join(tmpDir, 'bad5b')),
      /Disallowed Windows path syntax/i
    );

    const dupCaseTar = zlib.gzipSync(
      Buffer.concat([
        buildTarRecord('agy-plugins-main/plugins/codex-bridge/src/Dup.mjs', Buffer.from('a'), '0'),
        buildTarRecord('agy-plugins-main/plugins/codex-bridge/src/dup.mjs', Buffer.from('b'), '0'),
        Buffer.alloc(1024, 0),
      ])
    );
    assert.throws(
      () => extractPluginFromTarGz(dupCaseTar, path.join(tmpDir, 'bad6')),
      /case-colliding archive entry/i
    );

    const badPaxTar = zlib.gzipSync(
      Buffer.concat([
        buildTarRecord('PaxHeaders.0/file', Buffer.from('bad_pax_line_no_length\n'), 'x'),
        buildTarRecord('agy-plugins-main/plugins/codex-bridge/plugin.json', Buffer.from('{}'), '0'),
        Buffer.alloc(1024, 0),
      ])
    );
    assert.throws(
      () => extractPluginFromTarGz(badPaxTar, path.join(tmpDir, 'bad7')),
      /Malformed PAX/i
    );

    // 2. Extraction filters runtime files only, exercises PAX 'x' >100 char path, validates real PLUGIN_ROOT graph
    const longSubPath = `src/${'nested/'.repeat(12)}deep_helper.mjs`;
    const { gz: gz042, commitSha } = makeFakePluginTarGz('0.4.2', {
      'src/new-helper.mjs': 'export const added = true;\n',
      [longSubPath]: 'export const deep = 1;\n',
    });
    const stageOk = path.join(tmpDir, 'stage-ok');
    const extracted = extractPluginFromTarGz(gz042, stageOk);
    assert.equal(extracted.commit_sha, commitSha);
    assert.equal(fs.existsSync(path.join(stageOk, longSubPath)), true);
    assert.equal(fs.existsSync(path.join(stageOk, 'test', 'ignored.test.mjs')), false);
    assert.equal(fs.existsSync(path.join(stageOk, 'scripts', 'ignored.mjs')), false);
    assert.equal(fs.existsSync(path.join(stageOk, 'ui', 'src', 'ignored.ts')), false);
    const validated = validateStagedPlugin(stageOk, { currentDiskVersion: '0.4.1', expectedVersion: '0.4.2' });
    assert.equal(validated.version, '0.4.2');

    // Broken static import / ESM syntax in staged server must fail validation
    const stageBrokenGraph = path.join(tmpDir, 'stage-broken-graph');
    extractPluginFromTarGz(
      makeFakePluginTarGz('0.4.2', { 'src/mcp-server.mjs': "import './missing-module.mjs';\n" }).gz,
      stageBrokenGraph
    );
    assert.throws(
      () => validateStagedPlugin(stageBrokenGraph, { currentDiskVersion: '0.4.1' }),
      /Missing required file.*missing-module\.mjs/i
    );

    const stageSyntaxErr = path.join(tmpDir, 'stage-syntax-err');
    extractPluginFromTarGz(
      makeFakePluginTarGz('0.4.2', { 'src/mcp-server.mjs': 'const broken = ;\n' }).gz,
      stageSyntaxErr
    );
    assert.throws(
      () => validateStagedPlugin(stageSyntaxErr, { currentDiskVersion: '0.4.1' }),
      /ESM syntax check failed/i
    );

    // Real PLUGIN_ROOT runtime copy must pass validateStagedPlugin including static ESM graph
    const realCopyDir = path.join(tmpDir, 'real-copy');
    copyRuntimeFiles(PLUGIN_ROOT, realCopyDir);
    assert.equal(validateStagedPlugin(realCopyDir, { requireNewer: false }).version.length > 0, true);

    // 3. Seed an installed fake target directory at v0.4.1 with an obsolete file in src/
    const targetDir = path.join(tmpDir, 'installed-codex-bridge');
    const workDir = path.join(tmpDir, 'work');
    const { gz: gz041 } = makeFakePluginTarGz('0.4.1', {
      'src/obsolete-file.mjs': 'export const old = 1;\n',
    });
    extractPluginFromTarGz(gz041, targetDir);

    // Spin up local HTTP server serving manifest + tarballs + disallowed redirect test
    let remoteManifestVersion = '0.4.2';
    let remoteTarballGz = gz042;
    let manifestHits = 0;
    server = http.createServer((req, res) => {
      if (req.url === '/plugin.json') {
        manifestHits += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ name: 'codex-bridge', version: remoteManifestVersion }));
        return;
      }
      if (req.url === '/tarball.tar.gz') {
        res.writeHead(200, { 'content-type': 'application/gzip' });
        res.end(remoteTarballGz);
        return;
      }
      if (req.url === '/bad-redirect') {
        res.writeHead(302, { location: 'https://example.com/evil.json' });
        res.end();
        return;
      }
      if (req.url === '/bad-repo-redirect') {
        res.writeHead(302, { location: 'https://github.com/other/evil/raw/main/plugin.json' });
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const env = {
      CODEX_BRIDGE_TEST_MODE: '1',
      CODEX_BRIDGE_UPDATE_TARGET: targetDir,
      CODEX_BRIDGE_UPDATE_WORK_DIR: workDir,
      CODEX_BRIDGE_UPDATE_MANIFEST_URL: `${baseUrl}/plugin.json`,
      CODEX_BRIDGE_UPDATE_TARBALL_URL: `${baseUrl}/tarball.tar.gz`,
    };
    resetUpdateCache();

    // Disallowed redirect host and disallowed GitHub repository path must both fail cleanly
    if (false) {
      // keep structure clear
    }
    const checkOtherRepo = await checkForUpdates({
      env: { ...env, CODEX_BRIDGE_UPDATE_MANIFEST_URL: `${baseUrl}/bad-repo-redirect` },
      runningVersion: '0.4.1',
      forceRefresh: true,
    });
    assert.equal(checkOtherRepo.ok, false);
    assert.match(checkOtherRepo.error, /disallowed repository path/i);

    const badCheck = await checkForUpdates({
      env: { ...env, CODEX_BRIDGE_UPDATE_MANIFEST_URL: `${baseUrl}/bad-redirect` },
      runningVersion: '0.4.1',
      forceRefresh: true,
    });
    assert.equal(badCheck.ok, false);
    assert.match(badCheck.error, /disallowed update host/i);

    // Symlink inside managed src/ directory must be rejected before backup or rollback
    const symlinkedTarget = path.join(tmpDir, 'symlinked-target');
    const outsideDir = path.join(tmpDir, 'outside-secret');
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(outsideDir, 'keep.txt'), 'must-not-delete', 'utf8');
    extractPluginFromTarGz(gz041, symlinkedTarget);
    fs.symlinkSync(
      outsideDir,
      path.join(symlinkedTarget, 'src', 'linked-out'),
      process.platform === 'win32' ? 'junction' : 'dir'
    );
    const symInspect = inspectUpdateTarget({ ...env, CODEX_BRIDGE_UPDATE_TARGET: symlinkedTarget });
    assert.equal(symInspect.is_symlink, true);
    assert.equal(symInspect.can_self_update, false);
    await assert.rejects(
      () =>
        applyUpdate({
          env: { ...env, CODEX_BRIDGE_UPDATE_TARGET: symlinkedTarget },
          runningVersion: '0.4.1',
          confirmed: true,
        }),
      /symlink\/junction/i
    );
    assert.equal(fs.existsSync(path.join(outsideDir, 'keep.txt')), true);

    // Same-version and version-drift checks
    remoteTarballGz = gz041;
    await assert.rejects(
      () => applyUpdate({ env, runningVersion: '0.4.1', confirmed: true }),
      /not newer than installed/i
    );
    remoteTarballGz = makeFakePluginTarGz('0.4.3').gz;
    await assert.rejects(
      () => applyUpdate({ env, runningVersion: '0.4.1', expectedVersion: '0.4.2', confirmed: true }),
      /changed after check/i
    );
    remoteTarballGz = gz042;

    // Real check detects 0.4.2 and caches result
    const check1 = await checkForUpdates({ env, runningVersion: '0.4.1' });
    assert.equal(check1.ok, true);
    assert.equal(check1.update_available, true);
    assert.equal(check1.latest_version, '0.4.2');
    assert.equal(manifestHits, 1);

    const checkCached = await checkForUpdates({ env, runningVersion: '0.4.1' });
    assert.equal(checkCached.cached, true);
    assert.equal(manifestHits, 1);

    // Guards: unconfirmed, active jobs, source checkout, downgrade, CDN lag
    await assert.rejects(
      () => applyUpdate({ env, runningVersion: '0.4.1', confirmed: false }),
      /explicit confirmation/i
    );
    await assert.rejects(
      () =>
        applyUpdate({
          env,
          runningVersion: '0.4.1',
          confirmed: true,
          jobManager: { listJobs: () => [{ status: 'running' }] },
        }),
      /still running/i
    );

    const sourceCheckoutDir = path.join(tmpDir, 'source-checkout');
    extractPluginFromTarGz(gz041, sourceCheckoutDir);
    fs.mkdirSync(path.join(sourceCheckoutDir, '.git'), { recursive: true });
    assert.equal(inspectUpdateTarget({ ...env, CODEX_BRIDGE_UPDATE_TARGET: sourceCheckoutDir }).source_checkout_blocked, true);
    await assert.rejects(
      () =>
        applyUpdate({
          env: { ...env, CODEX_BRIDGE_UPDATE_TARGET: sourceCheckoutDir },
          runningVersion: '0.4.1',
          confirmed: true,
        }),
      /source checkout/i
    );

    // CDN lag check: tarball is still 0.4.1 while expectedVersion is 0.4.2
    remoteTarballGz = gz041;
    await assert.rejects(
      () => applyUpdate({ env, runningVersion: '0.4.1', expectedVersion: '0.4.2', confirmed: true }),
      /CDN may still be propagating/i
    );

    // Downgrade check: tarball is 0.4.0 while disk is 0.4.1
    remoteTarballGz = makeFakePluginTarGz('0.4.0').gz;
    await assert.rejects(
      () => applyUpdate({ env, runningVersion: '0.4.1', confirmed: true }),
      /Refusing downgrade/i
    );

    // Deterministic mid-apply failure at plugin.json (written LAST, after README & src/new-helper.mjs) must selectively roll back 0.4.1
    remoteTarballGz = gz042;
    await assert.rejects(
      () =>
        applyUpdate({
          env,
          runningVersion: '0.4.1',
          expectedVersion: '0.4.2',
          confirmed: true,
          onBeforeFileWrite: async (relPath) => {
            if (relPath === 'plugin.json') {
              throw new Error('simulated failure before manifest promotion');
            }
          },
        }),
      /rolled back cleanly/i
    );
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(targetDir, 'plugin.json'), 'utf8')).version,
      '0.4.1'
    );
    assert.match(fs.readFileSync(path.join(targetDir, 'README.md'), 'utf8'), /0\.4\.1/);
    assert.equal(fs.existsSync(path.join(targetDir, 'src', 'obsolete-file.mjs')), true);
    assert.equal(fs.existsSync(path.join(targetDir, 'src', 'new-helper.mjs')), false);

    // Successful atomic update 0.4.1 -> 0.4.2
    const applied = await applyUpdate({
      env,
      runningVersion: '0.4.1',
      expectedVersion: '0.4.2',
      confirmed: true,
    });
    assert.equal(applied.ok, true);
    assert.equal(applied.previous_version, '0.4.1');
    assert.equal(applied.updated_version, '0.4.2');
    assert.equal(applied.commit_sha, commitSha);
    assert.equal(applied.restart_required, true);
    assert.equal(fs.existsSync(path.join(targetDir, 'src', 'obsolete-file.mjs')), false);
    assert.equal(fs.existsSync(path.join(targetDir, 'src', 'new-helper.mjs')), true);

    const postStatus = getUpdateStatus({ env, runningVersion: '0.4.1' });
    assert.equal(postStatus.restart_required, true);
    assert.equal(postStatus.disk_version, '0.4.2');
    assert.equal(fs.existsSync(path.join(workDir, 'update.lock')), false);
  } finally {
    resetUpdateCache();
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v0.4.2 JobManager.listJobs sorts running jobs first and includes events_count, last_activity_at, and idle_sec', async () => {
  const tmpDir = makeTempDir('cb-live-jobs-');
  let resolveRunningJob;
  const runningPromise = new Promise((resolve) => {
    resolveRunningJob = resolve;
  });
  let callIndex = 0;
  const activeTimestamp = new Date(Date.now() - 20_000).toISOString();
  const jm = new JobManager({
    sessionStore: { recordSession: () => {}, getSession: () => null },
    env: { ...process.env, CODEX_BRIDGE_TEST_MODE: '1' },
    startRun: () => {
      callIndex += 1;
      if (callIndex === 1) {
        return {
          pid: 1001,
          getProgress: () => ({ events_count: 1, last_activity_at: null, last_event: 'turn.completed' }),
          donePromise: Promise.resolve({
            status: 'completed',
            output: 'ok',
            exitCode: 0,
            stderr: '',
            timedOut: false,
            sessionId: null,
            usage: null,
          }),
          cancel: async () => ({ ok: true }),
        };
      }
      return {
        pid: 1002,
        getProgress: () => ({
          events_count: 7,
          last_activity_at: activeTimestamp,
          last_event: 'item.completed',
        }),
        donePromise: runningPromise,
        cancel: async () => ({ ok: true }),
      };
    },
  });

  try {
    await jm.startAndWait({
      kind: 'exec',
      cwd: tmpDir,
      mode: 'read-only',
      profile: 'fast',
      model: 'gpt-6.2-sol',
      reasoning_effort: 'high',
      prompt: 'finished first',
      wait_sec: 1,
      max_runtime_sec: 60,
      max_output_chars: 2000,
    });
    const pendingRes = await jm.startAndWait({
      kind: 'review',
      cwd: tmpDir,
      mode: 'read-only',
      profile: 'deep',
      model: 'gpt-6.2-astra',
      reasoning_effort: 'high',
      prompt: 'still running',
      wait_sec: 0.05,
      max_runtime_sec: 60,
      max_output_chars: 2000,
    });
    assert.equal(pendingRes.status, 'running');

    const jobs = jm.listJobs();
    assert.equal(jobs.length, 2);
    assert.equal(jobs[0].status, 'running');
    assert.equal(jobs[0].job_id, pendingRes.job_id);
    assert.equal(jobs[0].events_count, 7);
    assert.equal(jobs[0].last_activity_at, activeTimestamp);
    assert.ok(typeof jobs[0].idle_sec === 'number' && jobs[0].idle_sec >= 19 && jobs[0].idle_sec <= 30);

    assert.equal(jobs[1].status, 'completed');
    assert.equal(jobs[1].events_count, 1);
    assert.equal(jobs[1].idle_sec, undefined);
  } finally {
    resolveRunningJob({
      status: 'completed',
      output: 'done',
      exitCode: 0,
      stderr: '',
      timedOut: false,
      sessionId: null,
      usage: null,
    });
    await new Promise((r) => setTimeout(r, 20));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
