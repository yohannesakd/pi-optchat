// Run against the installed executable, from outside the source tree.
import { zstdDecompressSync } from 'node:zlib';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, renameSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';

const bin = resolve(process.argv[2]);
const home = mkdtempSync(join(tmpdir(), 'oc-'));
const env = { HOME: home, PATH: process.env.PATH, PI_OFFLINE: '1' };
const options = { cwd: home, env };
const cli = (...args) => execFileSync(bin, args, { ...options, encoding: 'utf8' }).trim();
const requests = [];
const server = createServer(async (req, res) => {
  if (req.method !== 'POST' || !['/v1/chat/completions', '/v1/codex/responses'].includes(req.url)) {
    console.log('Non-chat request', req.method, req.url);
    res.writeHead(404).end();
    return;
  }
  const body = Buffer.concat(await Array.fromAsync(req));
  requests.push(JSON.parse((req.headers['content-encoding'] === 'zstd' ? zstdDecompressSync(body) : body).toString()));
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  if (req.url.endsWith('/responses')) {
    const item = {type: 'message', id: 'msg_1', role: 'assistant', content: []};
    const output = {...item, content: [{type: 'output_text', text: 'Recorded.', annotations: []}]};
    for (const event of [
      {type: 'response.created', response: {id: 'resp_1'}},
      {type: 'response.output_item.added', output_index: 0, item},
      {type: 'response.output_item.done', output_index: 0, item: output},
      {type: 'response.completed', response: {id: 'resp_1', status: 'completed', output: [output]}},
    ]) res.write('data: ' + JSON.stringify(event) + '\n\n');
    return res.end();
  }
  for (const [delta, finish_reason] of [[{role: 'assistant', content: 'Recorded.'}, null], [{}, 'stop']]) {
    const event = {id: 'demo', object: 'chat.completion.chunk', model: 'demo', choices: [{index: 0, delta, finish_reason}]};
    res.write('data: ' + JSON.stringify(event) + '\n\n');
  }
  res.end('data: [DONE]\n\n');
});

async function turn(message, model = 'fixture/demo') {
  const child = spawn(bin, ['--mode', 'rpc', '--session', join(home, 'session.jsonl'), '--model', model], options);
  const closed = once(child, 'close');
  child.stderr.pipe(process.stderr);
  child.stdin.write(JSON.stringify({ type: 'prompt', message }) + '\n');
  let settled = false;
  try {
    for await (const line of createInterface({ input: child.stdout })) {
      const event = JSON.parse(line);
      if (event.type === 'message_end' && event.message.stopReason === 'error') assert.fail(event.message.errorMessage);
      if (event.type === 'response') assert.equal(event.success, true, event.error);
      if (event.method === 'setStatus') assert.ok(!event.statusText, event.statusText);
      if (event.type === 'extension_error') assert.fail(event.error);
      if (event.type === 'agent_settled') { settled = true; child.stdin.end(); }
    }
    assert.equal((await closed)[0], 0);
    assert.ok(settled);
  } finally { if (child.exitCode === null) child.kill(); }
}

try {
  console.log('Pi', cli('--version'));
  assert.equal(cli('compactor'), 'openai-codex/gpt-6-luna off');
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const dir = join(home, '.pi', 'agent');
  mkdirSync(dir, {recursive: true});
  const fixture = {baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1', api: 'openai-completions', apiKey: 'fixture', models: [{id: 'demo', name: 'Demo'}]};
  writeFileSync(join(dir, 'models.json'), JSON.stringify({providers: {fixture}}));
  assert.equal(cli('compactor', 'fixture/demo', 'off'), 'fixture/demo off');
  await turn('Remember the label apricot.');
  await turn('What was the label?');
  assert.match(JSON.stringify(requests.at(-1).messages), /apricot/);
  const profiles = join(home, '.optchat-t3', 'profiles');
  assert.equal(readdirSync(profiles).length, 1);
  const profile = join(profiles, readdirSync(profiles)[0]);
  const main = join(profile, 'main');
  const records = readdirSync(main).flatMap(name => readFileSync(join(main, name), 'utf8').trim().split('\n'));
  assert.equal(records.length, 4);
  assert.equal(JSON.parse(readFileSync(join(profile,'config.json'))).treeArity, 8);
  console.log('Installed RPC restart passed. One profile, four records, prior evidence in the second request.');
  const claim = {'https://api.openai.com/auth': {chatgpt_account_id: 'fixture'}};
  const codex = {...fixture, api: 'openai-codex-responses', apiKey: 'fixture.' + Buffer.from(JSON.stringify(claim)).toString('base64url') + '.fixture'};
  writeFileSync(join(dir, 'models.json'), JSON.stringify({providers: {fixture, codex}}));
  await turn('Remember the label peach.', 'codex/demo');
  const first = requests.at(-1);
  assert.ok(first.input?.length && first.prompt_cache_key);
  const cache = join(profile, '.optchat-cache', 'codex.json');
  const legacyDir = join(home, '.optchat-t3', 'cache');
  const legacy = join(legacyDir, basename(profile) + '.json');
  // Simulate an upgrade from t3.2 before resuming the same Pi session.
  mkdirSync(legacyDir, { recursive: true });
  assert.match(readFileSync(cache, 'utf8'), /peach/);
  assert.equal(existsSync(legacy), false);
  renameSync(cache, legacy);
  assert.match(readFileSync(legacy, 'utf8'), /peach/);
  await turn('What comes next?', 'codex/demo');
  const second = requests.at(-1);
  assert.equal(second.prompt_cache_key, first.prompt_cache_key);
  assert.ok(JSON.stringify(second.tools) === JSON.stringify(first.tools), 'Codex tools changed');
  assert.ok(JSON.stringify(second.input.slice(0, first.input.length)) === JSON.stringify(first.input), 'Codex restart changed the prefix');
  assert.match(JSON.stringify(second.input.slice(first.input.length)), /What comes next/);
  assert.match(JSON.stringify(second.input.slice(first.input.length)), /Recorded\./);
  assert.equal(requests.length, 4);
  console.log('Codex restart preserved the cache key, tools and all', JSON.stringify(first.input).length, 'input characters.');
  assert.match(readFileSync(cache, 'utf8'), /What comes next/);
  execFileSync('git', ['-C', profile, 'diff', '--exit-code', 'HEAD', '--', 'main']);
  const history = execFileSync('git', ['-C', profile, 'log', '--all', '--format=', '--name-only'], { encoding: 'utf8' });
  assert.match(history, /main\//);
  assert.doesNotMatch(history, /\.optchat-cache/);
  rmSync(profile, { recursive: true });
  assert.equal(existsSync(legacy), false, 'profile deletion left the old Codex cache behind');
  assert.equal(existsSync(cache), false);
  console.log('Profile deletion removed the restart cache. No checkpoint included it.');
} finally {
  server.close();
  rmSync(home, {recursive: true, force: true});
}
