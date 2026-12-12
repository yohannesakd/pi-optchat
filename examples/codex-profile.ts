import { createProfile, defaults, profilePath, saveConfig } from '../src/profiles.ts';

export const provider = 'openai-codex';
export const model = 'gpt-6.3-astra';
export const compactor = { provider, model: 'gpt-6-luna', thinking: 'low' } as const;
export function createCodexProfile(name: string) {
  const main = { provider, model, thinking: 'medium' } as const;
  createProfile(name);
  saveConfig(profilePath(name), { ...defaults, main, subagent: main, compactor,
    memorySearch: true, treeArity: 8, contextFreeMerges: true });
}
