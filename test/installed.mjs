// Run against the installed executable, from outside the source tree.
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';

const bin = resolve(process.argv[2]);
const home = mkdtempSync(join(tmpdir(), 'oc-'));
const env = { HOME: home, PATH: process.env.PATH, PI_OFFLINE: '1' };
const options = { cwd: home, env };
const cli = (...args) => execFileSync(bin, args, { ...options, encoding: 'utf8' }).trim();
const requests = [];
const server = createServer(async (req, res) => {
  if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
    console.log('Non-chat request', req.method, req.url);
    res.writeHead(404).end();
    return;
  }
  let body = '';
  for await (const chunk of req) body += chunk;
  requests.push(JSON.parse(body));
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  for (const [delta, finish_reason] of [[{role: 'assistant', content: 'Recorded.'}, null], [{}, 'stop']]) {
    const event = {id: 'demo', object: 'chat.completion.chunk', model: 'demo', choices: [{index: 0, delta, finish_reason}]};
    res.write('data: ' + JSON.stringify(event) + '\n\n');
  }
  res.end('data: [DONE]\n\n');
});

async function turn(message) {
  const child = spawn(bin, ['--mode', 'rpc', '--session', join(home, 'session.jsonl'), '--model', 'fixture/demo'], options);
  const closed = once(child, 'close');
  child.stderr.pipe(process.stderr);
  child.stdin.write(JSON.stringify({ type: 'prompt', message }) + '\n');
  let settled = false;
  try {
    for await (const line of createInterface({ input: child.stdout })) {
      const event = JSON.parse(line);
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
} finally {
  server.close();
  rmSync(home, {recursive: true, force: true});
}
