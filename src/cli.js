#!/usr/bin/env node
import { runBridge } from './bridge.js';
import { runInit } from './init.js';

if (process.argv.length === 2) {
  try {
    await runBridge();
  } catch {
    process.stderr.write('BlockVectra MCP：启动失败。\n');
    process.exitCode = 1;
  }
} else if (process.argv[2] === 'init') {
  process.exitCode = await runInit(process.argv.slice(3));
} else {
  process.stderr.write('BlockVectra MCP：不接受命令行参数，请使用环境变量配置。\n');
  process.exitCode = 1;
}
