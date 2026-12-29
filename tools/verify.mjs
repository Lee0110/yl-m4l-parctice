#!/usr/bin/env node
'use strict';

/*
 * 统一验证入口（评审 ENG-02）：
 *   1. 先重建全部产物并写新鲜度清单（避免测试读到过期 bundle/amxd）
 *   2. 再运行 test/*.test.js
 * 用法：npm test / node tools/verify.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const buildArgs = [path.join(ROOT, 'tools', 'build.mjs')];
if (process.argv.includes('--loop')) buildArgs.push('--loop');
else if (process.argv.includes('--candidate')) buildArgs.push('--candidate');
const build = spawnSync(process.execPath, buildArgs, {
  cwd: ROOT,
  stdio: 'inherit',
});
if (build.status !== 0) {
  console.error('verify: build failed');
  process.exit(build.status === null ? 1 : build.status);
}

const tests = fs.readdirSync(path.join(ROOT, 'test'))
  .filter((name) => /\.test\.js$/.test(name))
  .sort()
  .map((name) => path.join('test', name));

const run = spawnSync(process.execPath, ['--test', ...tests], {
  cwd: ROOT,
  stdio: 'inherit',
});
process.exit(run.status === null ? 1 : run.status);
