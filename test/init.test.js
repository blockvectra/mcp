import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { FREE_KEY_URL, runInit } from '../src/init.js';

function makeIo() {
  let out = '';
  let err = '';
  return {
    stdout: { write: s => { out += s; } },
    stderr: { write: s => { err += s; } },
    out: () => out,
    err: () => err,
  };
}

function makeTempHome(t) {
  const dir = mkdtempSync(join(tmpdir(), 'bv-mcp-init-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('init --dry-run previews without writing files and redacts api key', async t => {
  const homeDir = makeTempHome(t);
  const secret = `bv_test_${randomUUID()}`;
  const io = makeIo();

  const code = await runInit(['--client', 'cursor', '--key', secret, '--dry-run'], {
    homeDir,
    platform: 'darwin',
    env: {},
    stdout: io.stdout,
    stderr: io.stderr,
  });

  assert.equal(code, 0);
  assert.equal(io.err(), '');
  assert.match(io.out(), /\[dry-run\] Cursor: created/);
  assert.ok(!io.out().includes(secret), 'stdout must not leak API key');
  assert.ok(!existsSync(join(homeDir, '.cursor', 'mcp.json')), 'dry-run must not write file');
});

test('init merges JSON configs idempotently and preserves sibling servers', async t => {
  const homeDir = makeTempHome(t);
  const cursorDir = join(homeDir, '.cursor');
  mkdirSync(cursorDir, { recursive: true });
  const cursorPath = join(cursorDir, 'mcp.json');
  writeFileSync(cursorPath, JSON.stringify({
    mcpServers: {
      other: { command: 'node', args: ['other.js'] },
    },
    extraSetting: true,
  }, null, 2));

  const secret = `bv_test_${randomUUID()}`;
  const io1 = makeIo();
  assert.equal(await runInit(['--client', 'cursor,vscode', '--key', secret], {
    homeDir,
    platform: 'linux',
    env: {},
    stdout: io1.stdout,
    stderr: io1.stderr,
  }), 0);
  assert.equal(io1.err(), '');
  assert.ok(!io1.out().includes(secret));

  const cursorCfg = JSON.parse(readFileSync(cursorPath, 'utf8'));
  assert.equal(cursorCfg.extraSetting, true);
  assert.deepEqual(cursorCfg.mcpServers.other, { command: 'node', args: ['other.js'] });
  assert.deepEqual(cursorCfg.mcpServers.blockvectra, {
    command: 'npx',
    args: ['-y', '@blockvectra/mcp'],
    env: { BLOCKVECTRA_API_KEY: secret },
  });

  const vscodeCfg = JSON.parse(readFileSync(join(homeDir, '.vscode', 'mcp.json'), 'utf8'));
  assert.deepEqual(vscodeCfg.servers.blockvectra, {
    command: 'npx',
    args: ['-y', '@blockvectra/mcp'],
    env: { BLOCKVECTRA_API_KEY: secret },
  });

  // Second run updates cleanly without duplicating or dropping siblings.
  const io2 = makeIo();
  assert.equal(await runInit(['--client', 'cursor', '--docs-only'], {
    homeDir,
    platform: 'linux',
    env: {},
    stdout: io2.stdout,
    stderr: io2.stderr,
  }), 0);
  const cursorCfg2 = JSON.parse(readFileSync(cursorPath, 'utf8'));
  assert.deepEqual(cursorCfg2.mcpServers.other, { command: 'node', args: ['other.js'] });
  assert.deepEqual(cursorCfg2.mcpServers.blockvectra, {
    command: 'npx',
    args: ['-y', '--package', '@blockvectra/mcp', 'blockvectra-docs-mcp'],
  });
});

test('init updates Codex TOML idempotently without corrupting other sections', async t => {
  const homeDir = makeTempHome(t);
  const codexDir = join(homeDir, '.codex');
  mkdirSync(codexDir, { recursive: true });
  const tomlPath = join(codexDir, 'config.toml');
  writeFileSync(tomlPath, [
    'model = "o3"',
    '',
    '[mcp_servers.other]',
    'command = "npx"',
    'args = ["-y", "other-mcp"]',
    '',
  ].join('\n'));

  const secret = `bv_test_${randomUUID()}`;
  const io1 = makeIo();
  assert.equal(await runInit(['--client', 'codex', '--key', secret], {
    homeDir,
    platform: 'darwin',
    env: {},
    stdout: io1.stdout,
    stderr: io1.stderr,
  }), 0);
  assert.ok(!io1.out().includes(secret));

  const first = readFileSync(tomlPath, 'utf8');
  assert.match(first, /model = "o3"/);
  assert.match(first, /\[mcp_servers\.other\]/);
  assert.match(first, /\[mcp_servers\.blockvectra\]/);
  assert.match(first, /\[mcp_servers\.blockvectra\.env\]/);
  assert.ok(first.includes(secret));

  // Re-run without key replaces both table and old env sub-table cleanly.
  const io2 = makeIo();
  assert.equal(await runInit(['--client', 'codex'], {
    homeDir,
    platform: 'darwin',
    env: {},
    stdout: io2.stdout,
    stderr: io2.stderr,
  }), 0);
  const second = readFileSync(tomlPath, 'utf8');
  assert.equal((second.match(/\[mcp_servers\.blockvectra\]/g) || []).length, 1);
  assert.ok(!second.includes('[mcp_servers.blockvectra.env]'));
  assert.ok(!second.includes(secret));
  assert.ok(io2.out().includes(FREE_KEY_URL));
});

test('init refuses to overwrite malformed JSON', async t => {
  const homeDir = makeTempHome(t);
  const brokenPath = join(homeDir, '.claude.json');
  writeFileSync(brokenPath, '{not valid json');

  const io = makeIo();
  const code = await runInit(['--client', 'claude-code'], {
    homeDir,
    platform: 'darwin',
    env: {},
    stdout: io.stdout,
    stderr: io.stderr,
  });

  assert.equal(code, 1);
  assert.match(io.err(), /Invalid JSON/);
  assert.equal(readFileSync(brokenPath, 'utf8'), '{not valid json');
});

test('init auto-detects installed clients and handles empty detection gracefully', async t => {
  const emptyHome = makeTempHome(t);
  const ioEmpty = makeIo();
  assert.equal(await runInit([], {
    homeDir: emptyHome,
    platform: 'darwin',
    env: {},
    stdout: ioEmpty.stdout,
    stderr: ioEmpty.stderr,
  }), 0);
  assert.match(ioEmpty.out(), /No supported MCP client directories detected/);
  assert.ok(ioEmpty.out().includes(FREE_KEY_URL));

  const detectedHome = makeTempHome(t);
  mkdirSync(join(detectedHome, '.cursor'), { recursive: true });
  const ioDetected = makeIo();
  assert.equal(await runInit([], {
    homeDir: detectedHome,
    platform: 'darwin',
    env: {},
    stdout: ioDetected.stdout,
    stderr: ioDetected.stderr,
  }), 0);
  assert.match(ioDetected.out(), /Cursor: created/);
  assert.ok(existsSync(join(detectedHome, '.cursor', 'mcp.json')));
});

test('CLI routes init subcommand and never echoes unknown args or keys', { timeout: 5000 }, async t => {
  const cliPath = fileURLToPath(new URL('../src/cli.js', import.meta.url));
  const secret = `bv_secret_${randomUUID()}`;

  const proc = spawn(process.execPath, [cliPath, 'init', `--unknown-${secret}`], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => { if (proc.exitCode === null) proc.kill('SIGKILL'); });
  let stdout = '';
  let stderr = '';
  proc.stdout.on('data', d => { stdout += d; });
  proc.stderr.on('data', d => { stderr += d; });
  assert.equal((await once(proc, 'exit'))[0], 1);
  assert.equal(stdout, '');
  assert.ok(!stderr.includes(secret), 'stderr must not echo unknown argument');
});
