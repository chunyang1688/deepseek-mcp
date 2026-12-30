import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { callTool } from '../src/tools.mjs';
import { runCli } from '../src/cli.mjs';

test('真实 Harness 经回环模拟服务完成任务并续接', { timeout: 130000 }, async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-test-'));
  process.env.DEEPSEEK_API_KEY = randomUUID();
  process.env.DEEPSEEK_MCP_ROOT = dir;
  const requests = [];
  let tryWrite = false;
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push(body);
    const events = [
      { type: 'message_start', message: { id: randomUUID(), role: 'assistant', model: 'offline',
        type: 'message', content: [], usage: { input_tokens: 5, output_tokens: 0 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '本地响应' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 3 } },
      { type: 'message_stop' },
    ];
    if (tryWrite && req.url.endsWith('/messages')) {
      tryWrite = false;
      events[1].content_block = { type: 'tool_use', id: 'write_test', name: 'write', input: {} };
      events[2].delta = { type: 'input_json_delta',
        partial_json: JSON.stringify({ file_path: 'blocked.txt', content: 'test' }) };
      events[4].delta.stop_reason = 'tool_use';
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end(events.map((event) => 'data: ' + JSON.stringify(event) + '\n\n').join(''));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const execute = (opts) => runCli({ ...opts, args: [String(server.address().port), ...opts.args] },
    path.join(import.meta.dirname, 'local-dsh.mjs'));
  const first = await callTool('deepseek_run_task', { prompt: 'first-message', timeout_ms: 40000 }, { execute });
  assert.equal(first.payload.status, 'ok');
  assert.equal(first.payload.output, '本地响应');
  const second = await callTool('deepseek_resume_task', {
    session_id: first.payload.session_id, prompt: 'second-message', timeout_ms: 40000,
  }, { execute });
  assert.equal(second.payload.status, 'ok');
  assert.equal(second.payload.session_id, first.payload.session_id);
  assert.ok(requests.at(-1).includes('first-message') && requests.at(-1).includes('second-message'));
  tryWrite = true;
  const denied = await callTool('deepseek_run_task', { prompt: 'write-test', timeout_ms: 40000 }, { execute });
  assert.equal(existsSync(path.join(dir, 'blocked.txt')), false);
  assert.equal(denied.payload.status, 'permission_blocked');
});
