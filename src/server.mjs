#!/usr/bin/env node
// src/server.mjs
// 本地 stdio MCP 服务：换行分隔的 JSON-RPC 2.0（MCP stdio 传输）。
//
// 设计要点：
// - stdout 只允许出现协议消息，任何日志都走 stderr；
// - ping / initialize / tools/list 立即应答，不排在任何长任务后面；
// - 只有 tools/call 串行排队（避免多个 DeepSeek Harness 抢同一台机器资源）；
// - 收到 notifications/cancelled 立即 abort：排队中的请求直接跳过，运行中的请求杀掉 CLI 进程树。

import { TOOLS, callTool } from './tools.mjs';

const SERVER_INFO = { name: 'deepseek-mcp-stdio', version: '0.1.0' };
const SUPPORTED_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05', '2024-10-07'];
const FALLBACK_PROTOCOL_VERSION = '2024-11-05';
// 留足 1 MiB UTF-8 提示词经过 JSON 转义后的空间。
const MAX_REQUEST_BYTES = 8 * 1024 * 1024;

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function reply(id, result) {
  send({ jsonrpc: '2.0', id, result });
}

function replyError(id, code, message, data) {
  const error = { code, message };
  if (data !== undefined) error.data = data;
  send({ jsonrpc: '2.0', id, error });
}

// requestId -> AbortController（包含排队中与运行中的所有请求）
const requests = new Map();

// 串行队列：只用于 tools/call
let queueTail = Promise.resolve();
function enqueue(job) {
  const run = queueTail.then(job, job);
  queueTail = run.then(
    () => {},
    () => {},
  );
  return run;
}

async function handleToolsCall(id, params) {
  const name = params && params.name;
  if (typeof name !== 'string' || !name) {
    replyError(id, -32602, 'tools/call 缺少 name');
    return;
  }

  if (requests.has(id)) {
    replyError(id, -32600, '重复的请求 ID');
    return;
  }
  const controller = new AbortController();
  requests.set(id, { controller });

  await enqueue(async () => {
    try {
      // 排队期间被取消：不启动 CLI，也不回响应（MCP 取消语义：被取消的请求不应再收到响应）
      if (controller.signal.aborted) {
        return;
      }
      const { isError, payload } = await callTool(name, params.arguments, { signal: controller.signal });
      // 执行期间被取消：runCli 已终止子进程，这里不再补发响应
      if (controller.signal.aborted) {
        return;
      }
      const result = { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }] };
      if (isError) result.isError = true;
      reply(id, result);
    } finally {
      requests.delete(id);
    }
  });
}

async function dispatch(message) {
  const { id, method, params } = message;
  const isNotification = id === undefined || id === null;

  // 协议要求：通知（无 id）绝不产生响应。取消通知在这里立即处理。
  if (isNotification) {
    if (method === 'notifications/cancelled') {
      const requestId = params && params.requestId;
      const entry = requests.get(requestId);
      if (entry) {
        entry.controller.abort();
      }
      return;
    }
    return;
  }

  switch (method) {
    case 'initialize': {
      const requested = params && params.protocolVersion;
      const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : FALLBACK_PROTOCOL_VERSION;
      reply(id, {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions:
          '用 deepseek_run_task 让本机 DeepSeek Harness 执行任务，返回的 session_id 可用于 deepseek_resume_task 续接会话。保留 Harness 权限控制，本服务不会自动批准；长任务可用 notifications/cancelled 取消。',
      });
      return;
    }
    case 'ping':
      // 立即应答：即使有长任务在跑，也不能让客户端的心跳/取消通道被阻塞
      reply(id, {});
      return;
    case 'tools/list':
      reply(id, { tools: TOOLS });
      return;
    case 'tools/call':
      await handleToolsCall(id, params || {});
      return;
    case 'resources/list':
      reply(id, { resources: [] });
      return;
    case 'prompts/list':
      reply(id, { prompts: [] });
      return;
    default:
      replyError(id, -32601, '不支持的方法');
  }
}

function handleLine(line) {
  const trimmed = line.trim();
  if (!trimmed) return;

  let message;
  try {
    message = JSON.parse(trimmed);
  } catch {
    replyError(null, -32700, 'JSON 解析失败');
    return;
  }

  if (!message || typeof message !== 'object' || Array.isArray(message)) {
    replyError(null, -32600, '无效的 JSON-RPC 消息');
    return;
  }

  // 只有 tools/call 内部会排队；其余方法（含 ping、取消通知）总是立即处理
  dispatch(message).catch(() => {
    if (message.id !== undefined && message.id !== null) {
      replyError(message.id, -32603, '服务内部错误');
    }
  });
}

let lineChunks = [];
let lineBytes = 0;
let discardLine = false;

function finishLine() {
  if (discardLine) {
    replyError(null, -32700, 'JSON-RPC 消息超过 8 MiB');
  } else if (lineBytes > 0) {
    handleLine(Buffer.concat(lineChunks, lineBytes).toString('utf8'));
  }
  lineChunks = [];
  lineBytes = 0;
  discardLine = false;
}

process.stdin.on('data', (chunk) => {
  let start = 0;
  while (start < chunk.length) {
    const newline = chunk.indexOf(0x0a, start);
    const end = newline < 0 ? chunk.length : newline;
    if (!discardLine) {
      lineBytes += end - start;
      if (lineBytes > MAX_REQUEST_BYTES) {
        lineChunks = [];
        discardLine = true;
      } else if (end > start) {
        lineChunks.push(chunk.subarray(start, end));
      }
    }
    if (newline < 0) break;
    finishLine();
    start = newline + 1;
  }
});

process.stdin.on('end', () => {
  finishLine();
  // 客户端关闭 stdin：取消所有在跑/排队请求，等队列排空后退出
  for (const { controller } of requests.values()) {
    try {
      controller.abort();
    } catch {
      /* 忽略 */
    }
  }
  queueTail.finally(() => process.exit(0));
});
