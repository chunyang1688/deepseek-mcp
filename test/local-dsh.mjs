import { runCli } from '../node_modules/@deepseek-ai/dsh/lib/bin.js';
import path from 'node:path';

const [port] = process.argv.splice(2, 1);
process.env.DSH_HOME = path.join(process.cwd(), 'harness-home');
process.env.DEEPSEEK_BASE_URL = 'http://127.0.0.1:' + port;
await runCli();
