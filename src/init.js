import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const FREE_KEY_URL = 'https://blockvectra.com/get-api-key/?ref=mcp-cli-init';

const SUPPORTED_CLIENTS = [
  'claude-code',
  'claude-desktop',
  'cursor',
  'codex',
  'windsurf',
  'cline',
  'vscode',
];

const CLIENT_ALIASES = {
  claude: 'claude-code',
};

function getAppDataDir(home, env) {
  return env?.APPDATA || join(home, 'AppData', 'Roaming');
}

export function getClientTargets({ homeDir = homedir(), platform = process.platform, env = process.env } = {}) {
  const appData = getAppDataDir(homeDir, env);
  const claudeDesktopPath = platform === 'darwin'
    ? join(homeDir, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json')
    : platform === 'win32'
      ? join(appData, 'Claude', 'claude_desktop_config.json')
      : join(homeDir, '.config', 'Claude', 'claude_desktop_config.json');

  const clinePath = platform === 'darwin'
    ? join(homeDir, 'Library', 'Application Support', 'Code', 'User', 'globalStorage', 'saoudrizwan.claude-dev', 'settings', 'cline_mcp_settings.json')
    : platform === 'win32'
      ? join(appData, 'Code', 'User', 'globalStorage', 'saoudrizwan.claude-dev', 'settings', 'cline_mcp_settings.json')
      : join(homeDir, '.config', 'Code', 'User', 'globalStorage', 'saoudrizwan.claude-dev', 'settings', 'cline_mcp_settings.json');

  return {
    'claude-code': {
      id: 'claude-code',
      label: 'Claude Code',
      format: 'json',
      rootKey: 'mcpServers',
      path: join(homeDir, '.claude.json'),
      detectPaths: [join(homeDir, '.claude.json'), join(homeDir, '.claude')],
    },
    'claude-desktop': {
      id: 'claude-desktop',
      label: 'Claude Desktop',
      format: 'json',
      rootKey: 'mcpServers',
      path: claudeDesktopPath,
      detectPaths: [claudeDesktopPath, dirname(claudeDesktopPath)],
    },
    cursor: {
      id: 'cursor',
      label: 'Cursor',
      format: 'json',
      rootKey: 'mcpServers',
      path: join(homeDir, '.cursor', 'mcp.json'),
      detectPaths: [join(homeDir, '.cursor', 'mcp.json'), join(homeDir, '.cursor')],
    },
    windsurf: {
      id: 'windsurf',
      label: 'Windsurf',
      format: 'json',
      rootKey: 'mcpServers',
      path: join(homeDir, '.codeium', 'windsurf', 'mcp_config.json'),
      detectPaths: [join(homeDir, '.codeium', 'windsurf', 'mcp_config.json'), join(homeDir, '.codeium', 'windsurf')],
    },
    cline: {
      id: 'cline',
      label: 'Cline',
      format: 'json',
      rootKey: 'mcpServers',
      path: clinePath,
      detectPaths: [clinePath, dirname(clinePath)],
    },
    vscode: {
      id: 'vscode',
      label: 'VS Code',
      format: 'json',
      rootKey: 'servers',
      path: join(homeDir, '.vscode', 'mcp.json'),
      detectPaths: [join(homeDir, '.vscode', 'mcp.json'), join(homeDir, '.vscode')],
    },
    codex: {
      id: 'codex',
      label: 'Codex',
      format: 'toml',
      path: join(homeDir, '.codex', 'config.toml'),
      detectPaths: [join(homeDir, '.codex', 'config.toml'), join(homeDir, '.codex')],
    },
  };
}

function buildServerEntry({ apiKey, docsOnly }) {
  const entry = {
    command: 'npx',
    args: docsOnly
      ? ['-y', '--package', '@blockvectra/mcp', 'blockvectra-docs-mcp']
      : ['-y', '@blockvectra/mcp'],
  };
  if (apiKey && !docsOnly) {
    entry.env = { BLOCKVECTRA_API_KEY: apiKey };
  }
  return entry;
}

function maskEntry(entry) {
  if (!entry.env) return entry;
  return {
    ...entry,
    env: { BLOCKVECTRA_API_KEY: '***' },
  };
}

function tomlString(value) {
  return JSON.stringify(String(value));
}

function renderCodexTomlBlock(entry) {
  const lines = [
    '[mcp_servers.blockvectra]',
    `command = ${tomlString(entry.command)}`,
    `args = [${entry.args.map(tomlString).join(', ')}]`,
  ];
  if (entry.env && entry.env.BLOCKVECTRA_API_KEY) {
    lines.push('', '[mcp_servers.blockvectra.env]', `BLOCKVECTRA_API_KEY = ${tomlString(entry.env.BLOCKVECTRA_API_KEY)}`);
  }
  return lines.join('\n');
}

function upsertCodexToml(existingText, entry) {
  const block = renderCodexTomlBlock(entry);
  if (!existingText.trim()) {
    return `${block}\n`;
  }

  const lines = existingText.split(/\r?\n/);
  const kept = [];
  let skipping = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^\[[^\]]+\]$/.test(trimmed)) {
      if (trimmed === '[mcp_servers.blockvectra]' || trimmed === '[mcp_servers.blockvectra.env]') {
        skipping = true;
        continue;
      }
      skipping = false;
    }
    if (!skipping) {
      kept.push(line);
    }
  }

  while (kept.length > 0 && kept[kept.length - 1].trim() === '') {
    kept.pop();
  }
  const prefix = kept.length > 0 ? `${kept.join('\n')}\n\n` : '';
  return `${prefix}${block}\n`;
}

function updateJsonConfig(target, entry, { dryRun }) {
  let parsed = {};
  const existed = existsSync(target.path);
  if (existed) {
    const raw = readFileSync(target.path, 'utf8');
    if (raw.trim() !== '') {
      let data;
      try {
        data = JSON.parse(raw);
      } catch {
        throw new Error(`Invalid JSON in ${target.path}; refusing to overwrite.`);
      }
      if (data === null || typeof data !== 'object' || Array.isArray(data)) {
        throw new Error(`Expected JSON object in ${target.path}; refusing to overwrite.`);
      }
      parsed = data;
    }
  }

  const rootKey = target.rootKey;
  const existingContainer = parsed[rootKey];
  if (existingContainer !== undefined && (existingContainer === null || typeof existingContainer !== 'object' || Array.isArray(existingContainer))) {
    throw new Error(`Expected "${rootKey}" to be an object in ${target.path}; refusing to overwrite.`);
  }

  const next = {
    ...parsed,
    [rootKey]: {
      ...(existingContainer || {}),
      blockvectra: entry,
    },
  };

  if (!dryRun) {
    mkdirSync(dirname(target.path), { recursive: true });
    writeFileSync(target.path, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  }

  return existed ? 'updated' : 'created';
}

function updateTomlConfig(target, entry, { dryRun }) {
  const existed = existsSync(target.path);
  const existingText = existed ? readFileSync(target.path, 'utf8') : '';
  const nextText = upsertCodexToml(existingText, entry);

  if (!dryRun) {
    mkdirSync(dirname(target.path), { recursive: true });
    writeFileSync(target.path, nextText, 'utf8');
  }

  return existed ? 'updated' : 'created';
}

function parseInitArgs(args) {
  const clients = [];
  let key;
  let docsOnly = false;
  let dryRun = false;
  let help = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--docs-only') {
      docsOnly = true;
    } else if (arg === '--client') {
      if (i + 1 >= args.length) {
        return { error: 'Missing value for --client.' };
      }
      i += 1;
      for (const raw of args[i].split(',')) {
        const name = raw.trim().toLowerCase();
        if (name) clients.push(name);
      }
    } else if (arg.startsWith('--client=')) {
      const val = arg.slice('--client='.length);
      if (!val) return { error: 'Missing value for --client.' };
      for (const raw of val.split(',')) {
        const name = raw.trim().toLowerCase();
        if (name) clients.push(name);
      }
    } else if (arg === '--key') {
      if (i + 1 >= args.length) {
        return { error: 'Missing value for --key.' };
      }
      i += 1;
      key = args[i];
    } else if (arg.startsWith('--key=')) {
      key = arg.slice('--key='.length);
    } else {
      // Never echo unknown arguments to avoid leaking accidental secrets.
      return { error: 'Unrecognized argument. Run `npx @blockvectra/mcp init --help` for usage.' };
    }
  }

  return { clients, key, docsOnly, dryRun, help };
}

function printHelp(stdout) {
  stdout.write([
    'Usage: npx -y @blockvectra/mcp init [options]',
    '',
    'Configure the BlockVectra MCP server for local AI coding clients.',
    '',
    'Options:',
    `  --client <list>  Target client(s): ${SUPPORTED_CLIENTS.join(', ')}, all`,
    '                   (comma-separated or repeatable; defaults to auto-detected clients)',
    '  --key <api_key>  BlockVectra API key (or set BLOCKVECTRA_API_KEY env var)',
    '  --docs-only      Configure the documentation-only bridge (no API key needed)',
    '  --dry-run        Preview target files and redacted config without writing',
    '  -h, --help       Show this help message',
    '',
    `Get a free $3 (30M CU) API key in 10s (no card required): ${FREE_KEY_URL}`,
    '',
  ].join('\n'));
}

export async function runInit(
  args = [],
  {
    homeDir = homedir(),
    platform = process.platform,
    env = process.env,
    stdout = process.stdout,
    stderr = process.stderr,
  } = {},
) {
  const parsed = parseInitArgs(args);
  if (parsed.error) {
    stderr.write(`BlockVectra MCP init: ${parsed.error}\n`);
    return 1;
  }

  if (parsed.help) {
    printHelp(stdout);
    return 0;
  }

  const targets = getClientTargets({ homeDir, platform, env });
  let selectedIds = [];

  if (parsed.clients.length > 0) {
    const seen = new Set();
    for (const raw of parsed.clients) {
      if (raw === 'all') {
        for (const id of SUPPORTED_CLIENTS) seen.add(id);
        continue;
      }
      const normalized = CLIENT_ALIASES[raw] || raw;
      if (!targets[normalized]) {
        stderr.write(`BlockVectra MCP init: unsupported client. Supported: ${SUPPORTED_CLIENTS.join(', ')}, all.\n`);
        return 1;
      }
      seen.add(normalized);
    }
    selectedIds = [...seen];
  } else {
    selectedIds = SUPPORTED_CLIENTS.filter(id => targets[id].detectPaths.some(p => existsSync(p)));
  }

  const apiKey = parsed.key !== undefined ? parsed.key : (env?.BLOCKVECTRA_API_KEY || '');
  const entry = buildServerEntry({ apiKey, docsOnly: parsed.docsOnly });
  const redactedEntry = maskEntry(entry);

  if (selectedIds.length === 0) {
    stdout.write('No supported MCP client directories detected automatically.\n');
    stdout.write(`Specify one explicitly, e.g.:\n  npx -y @blockvectra/mcp init --client cursor\n`);
    stdout.write(`Supported clients: ${SUPPORTED_CLIENTS.join(', ')}, all\n`);
    stdout.write(`\nManual MCP entry:\n${JSON.stringify({ mcpServers: { blockvectra: redactedEntry } }, null, 2)}\n`);
    if (!apiKey && !parsed.docsOnly) {
      stdout.write(`\nNeed an API key? Get a free $3 (30M CU) key in 10s (no card required):\n  ${FREE_KEY_URL}\n`);
    }
    return 0;
  }

  const results = [];
  for (const id of selectedIds) {
    const target = targets[id];
    try {
      const action = target.format === 'toml'
        ? updateTomlConfig(target, entry, { dryRun: parsed.dryRun })
        : updateJsonConfig(target, entry, { dryRun: parsed.dryRun });
      results.push({ target, action });
    } catch (err) {
      stderr.write(`BlockVectra MCP init: ${err instanceof Error ? err.message : 'failed to update config'}\n`);
      return 1;
    }
  }

  const prefix = parsed.dryRun ? '[dry-run] ' : '';
  for (const { target, action } of results) {
    stdout.write(`${prefix}${target.label}: ${action} ${target.path}\n`);
  }

  if (parsed.dryRun) {
    stdout.write(`\n${prefix}Server entry (API key redacted):\n${JSON.stringify(redactedEntry, null, 2)}\n`);
  }

  if (!apiKey && !parsed.docsOnly) {
    stdout.write(`\nConfigured in keyless mode (public RPC + docs). To unlock full history, Data API & higher limits,\n`);
    stdout.write(`get a free $3 (30M CU) API key in 10s (no card required, SIWE / GitHub / email):\n  ${FREE_KEY_URL}\n`);
    stdout.write(`Then re-run: npx -y @blockvectra/mcp init --key <your_api_key>\n`);
  } else if (apiKey && !parsed.docsOnly) {
    stdout.write(`\nAPI key configured (value redacted). Restart your client to load BlockVectra MCP.\n`);
  }

  return 0;
}
