import {existsSync, readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {join} from 'node:path';
import type { CustomEntry, ExtensionAPI } from '@earendil-works/pi-coding-agent';
import optchat from './src/index.ts';
import {createProfile, defaults, profilePath, loadConfig, saveConfig, dataHome} from './src/profiles.ts';

export default function t3(pi: ExtensionAPI) {
  pi.on('session_start', (_, ctx) => {
    const name = 't3-' + createHash('sha256').update(ctx.sessionManager.getSessionId()).digest('hex').slice(0,32);
    const dir = profilePath(name);
    const compactor = JSON.parse(readFileSync(join(dataHome(),'compactor.json'),'utf8'));
    if (!existsSync(dir)) {
      createProfile(name);
      saveConfig(dir, {...defaults, compactor, subagent: {provider:'openai-codex',model:'gpt-6-luna',thinking:'high'},
        memorySearch:true, treeArity:8, contextFreeMerges:true});
    } else {
      const config = loadConfig(dir);
      if (JSON.stringify(config.compactor) !== JSON.stringify(compactor)) saveConfig(dir,{...config, compactor});
    }
    const last = ctx.sessionManager.getEntries().findLast((e): e is CustomEntry => e.type === 'custom' && e.customType === 'optchat.profile');
    if (!last?.data || typeof last.data !== 'object' || !('name' in last.data) || last.data.name !== name) pi.appendEntry('optchat.profile',{name});
  });
  optchat(pi, { compactStatus: true });
}
