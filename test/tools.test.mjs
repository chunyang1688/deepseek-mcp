import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { callTool, parseRun, TOOLS } from '../src/tools.mjs';
import { runCli } from '../src/cli.mjs';

process.env.DEEPSEEK_MCP_ROOT = process.cwd();
delete process.env.DEEPSEEK_MCP_ALLOW_WRITE;
process.env.DEEPSEEK_API_KEY = randomUUID();
const id = 'session-' + randomUUID();
const start = { type: 'session', sessionId: id };
const end = { ...start, type: 'final', text: '完成', reason: { kind: 'completed' } };
const response = (...events) => ({ code: 0, stdout: events.map((e) => JSON.stringify(e)).join('\r\n') });

test('校验工具和输入，拒绝越界目录、权限升级、任意参数', async () => {
  const execute = () => assert.fail('禁止启动进程');
  for (const args of [
    { prompt: ' ' }, { prompt: 'x', permission_mode: 'danger-full-access' },
    { prompt: 'x', permission_mode: 'auto' }, { prompt: 'x', approval_policy: 'never' },
    { prompt: 'x', timeout_ms: 0 }, { prompt: 'x', cwd: '..' },
    { prompt: 'x', cwd: path.dirname(process.cwd()) }, { prompt: 'x', permission_mode: 'workspace-write' },
    { prompt: 'x', session_id: id }, { prompt: 'x', args: ['--add-dir'] },
  ]) assert.ok((await callTool('deepseek_run_task', args, { execute })).isError);
  assert.ok((await callTool('deepseek_cli_info', { command: 'x' }, { execute })).isError);
  for (const session_id of [undefined, '', '--help', id + '\n', 'latest']) {
    assert.ok((await callTool('deepseek_resume_task', { prompt: 'x', session_id }, { execute })).isError);
  }
});

test('新任务和续接都固定 ask，写权限要求双重选择', async () => {
  const seen = [];
  const execute = async (opts) => { seen.push(opts); return response(start, end); };
  process.env.DEEPSEEK_MCP_ALLOW_WRITE = '1';
  const prompt = '你好\n--help " & |';
  try {
    await callTool('deepseek_run_task', { prompt, permission_mode: 'workspace-write' }, { execute });
    await callTool('deepseek_resume_task', { session_id: id, prompt }, { execute });
  } finally {
    delete process.env.DEEPSEEK_MCP_ALLOW_WRITE;
  }
  assert.deepEqual(seen[0].args, ['--profile', 'headless', '--json', '--permission-mode',
    'workspace-write', '--approval-policy', 'ask', '-']);
  assert.deepEqual(seen[1].args, ['--profile', 'headless', '--json', '--permission-mode',
    'read-only', '--approval-policy', 'ask', '--session-id', id, '-']);
  assert.ok(seen.every((call) => call.input === prompt));
});

test('文本工具只读，检查完整提示词和翻译目标', async () => {
  for (const { name } of TOOLS.slice(4)) {
    const args = { text: '待处理材料' };
    if (name === 'deepseek_translate_text') args.target_language = '英语';
    const result = await callTool(name, args, { execute: async ({ mode, input }) => {
      assert.equal(mode, 'read-only');
      assert.ok(input.includes(args.text));
      if (args.target_language) assert.ok(input.includes(args.target_language));
      return response(start, end);
    } });
    assert.equal(result.payload.output, '完成');
  }
  assert.ok((await callTool('deepseek_translate_text', { text: 'test' })).isError);
  const long = await callTool('deepseek_review_code', { text: 'a'.repeat(262144) });
  assert.equal(long.payload.status, 'input_limit');
});

test('严格检查终态、退出码、工具错误和会话，不暴露中间事件', () => {
  const mid = { type: 'thinking', text: 'hidden' };
  assert.deepEqual(parseRun(response(start, mid, end)).payload, { status: 'ok', session_id: id, output: '完成' });
  for (const run of [
    response(start), response(start, { ...end, reason: null }),
    response(start, { ...end, sessionId: 'different' }), response(start, end, end),
    response(start, { type: 'tool_result', status: 'error' }, end),
    response(start, { type: 'error' }, end), { code: 0, stdout: 'bad' },
    { ...response(start, end), code: 1 },
  ]) assert.ok(parseRun(run).isError);
  assert.ok(parseRun(response(start, end), 'different').isError);
  const denied = { type: 'tool_result', status: 'error', error: { code: 'APPROVAL_UNAVAILABLE' } };
  assert.equal(parseRun(response(start, denied, end)).payload.status, 'permission_blocked');
  const redacted = parseRun(response(start, { ...end, text: process.env.DEEPSEEK_API_KEY }));
  assert.equal(redacted.payload.output, '<REDACTED>');
});

test('超时、主动取消均终止本次调用', async () => {
  const binary = path.join(import.meta.dirname, 'wait.mjs');
  const timeout = await runCli({ args: [], timeoutMs: 500 }, binary);
  assert.equal(timeout.status, 'timeout');
  assert.ok(timeout.cleanup_confirmed);
  const cancel = await runCli({ args: [], timeoutMs: 10000, signal: AbortSignal.timeout(500) }, binary);
  assert.equal(cancel.status, 'cancelled');
  assert.ok(cancel.cleanup_confirmed);
});
