#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const home = process.env.OPTCHAT_HOME ??= join(homedir(), '.optchat-t3');
const plain = args.some(arg => ['--no-session', '--no-extensions', '--version', '--help', '--list-models'].includes(arg));
const file = join(home, 'compactor.json');
if (!plain && !existsSync(file)) {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  try {
    writeFileSync(file, JSON.stringify({ provider: 'openai-codex', model: 'gpt-6-luna', thinking: 'off' }) + '\n',
      { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
}

if (args[0] === 'compactor') {
  if (args.length > 1) {
    const [, slug, thinking] = args;
    const split = slug.indexOf('/');
    const provider = slug.slice(0, split), model = slug.slice(split + 1);
    const { ModelRuntime } = await import('@earendil-works/pi-coding-agent');
    const { getSupportedThinkingLevels } = await import('@earendil-works/pi-ai');
    const runtime = await ModelRuntime.create();
    const entry = (await runtime.getAvailable(provider)).find(m => m.id === model);
    if (args.length !== 3 || split < 1 || !entry || !getSupportedThinkingLevels(entry).includes(thinking)) {
      console.error('Use pi-optchat compactor provider/model effort. Choose an available model and supported effort.');
      process.exit(1);
    }
    const tmp = file + '.' + process.pid;
    writeFileSync(tmp, JSON.stringify({ provider, model, thinking }) + '\n', { mode: 0o600 });
    renameSync(tmp, file);
  }
  const choice = JSON.parse(readFileSync(file, 'utf8'));
  console.log(choice.provider + '/' + choice.model, choice.thinking);
} else {
  // Resolve the pinned Pi CLI beside its SDK, including when npm hoists dependencies.
  const cli = new URL('./bundle/cli.js', import.meta.resolve('@earendil-works/pi-coding-agent'));
  const extension = fileURLToPath(new URL('../t3.ts', import.meta.url));
  const flags = plain ? [] : ['--extension', extension, '--optchat-connect', 'off'];
  process.argv = [process.execPath, fileURLToPath(cli), '--no-extensions', ...flags, ...args];
  await import(cli.href);
}
