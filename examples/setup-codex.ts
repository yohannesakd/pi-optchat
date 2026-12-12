import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getAgentDir, ModelRuntime } from '@earendil-works/pi-coding-agent';
import { record } from '../src/core/cache.ts';
import { listProfiles } from '../src/profiles.ts';
import { atomicWrite } from '../src/store.ts';
import { compactor, createCodexProfile, provider, model } from './codex-profile.ts';

const runtime = await ModelRuntime.create();
if (!runtime.isUsingOAuth(provider)) throw new Error('Use /login in Pi and select OpenAI Codex.');
if (!runtime.getModel(compactor.provider, compactor.model)) throw new Error('GPT-6 Luna is missing from the Pi catalog.');
if (!runtime.getModel(provider, model)) {
  const path = join(getAgentDir(), 'models.json');
  const current: unknown = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {};
  if (!record(current)) throw new Error('Invalid Pi models.json.');
  const providers = current.providers ?? {};
  if (!record(providers) || provider in providers)
    throw new Error('Existing provider configuration. Merge the model in examples/codex.json manually.');
  const catalog = JSON.parse(readFileSync(new URL('./codex.json', import.meta.url), 'utf8'));
  atomicWrite(path, JSON.stringify({ ...current, providers: { ...providers, ...catalog.providers } }, null, 2) + '\n');
}
if (!listProfiles().includes('codex')) createCodexProfile('codex');
