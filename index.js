import { defineTool } from '@deepseek-ai/dsh-tools';
import { runDoctor, formatReport } from './lib/probe.js';

export const name = 'net-doctor-ui';
// 只把 tools 声明为必需依赖：老版本没有 commands 服务也能激活，命令入口自动降级。
export const inject = ['tools'];

const USAGE = '用法：/netd <域名或URL> [--proxy http://127.0.0.1:7890] [--verbose] [--timeout 6000]';

function parseCommandInput(raw) {
  const tokens = String(raw ?? '').trim().split(/\s+/).filter(Boolean);
  let proxy, verbose = false, timeoutMs, target, detectProxy = true;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t === '--proxy') { proxy = tokens[++i]; continue; }
    if (t === '--verbose' || t === '-v') { verbose = true; continue; }
    if (t === '--timeout') { timeoutMs = Number(tokens[++i]); continue; }
    if (t === '--no-detect') { detectProxy = false; continue; }
    if (!target) target = t;
  }
  return { target, proxy, verbose, timeoutMs, detectProxy };
}

export function apply(ctx, config) {
  const defaultTimeout = Number(config?.defaultTimeoutMs) || 6000;

  const diagnose = async (args) => {
    try {
      const result = await runDoctor(args.target, {
        proxy: args.proxy,
        timeoutMs: args.timeoutMs ?? defaultTimeout,
        detectProxy: args.detectProxy,
      });
      return formatReport(result, { verbose: args.verbose === true });
    } catch (e) {
      const who = String(args.target ?? '').trim() || '（空目标）';
      return [
        `❌ ${who}`,
        `结论：无法诊断：${e?.message || e}`,
        '建议：写成 example.com 或 https://example.com 再试一次；只填域名即可，不用加空格。',
      ].join('\n');
    }
  };

  // 命令入口：可选依赖。DSH 版本没有 commands 服务时，这里不会执行，工具仍然可用。
  const withCommands = (scope) => {
    try {
      scope.commands.register({
        definitionId: 'dsh-net-doctor-ui',
        name: 'netd',
        description: 'Diagnose why a site will not open (DNS / port / TLS / HTTP / proxy)',
        input: { hint: '<host or url> [--proxy <url>] [--verbose] [--no-detect]', attachments: false },
        handler: async (invocation) => {
          const args = parseCommandInput(invocation.rawInput);
          if (!args.target) return { kind: 'error', text: USAGE };
          return { kind: 'success', text: await diagnose(args) };
        },
      });
    } catch (e) {
      ctx.logger?.warn?.(`net-doctor: /netd 注册失败（${e?.message || e}），工具入口不受影响`);
    }
  };
  try {
    if (typeof ctx.inject === 'function') ctx.inject(['commands'], withCommands);
    else if (ctx.commands) withCommands(ctx);
  } catch (e) {
    ctx.logger?.warn?.(`net-doctor: 命令通道不可用（${e?.message || e}），仅提供工具`);
  }

  ctx.tools.register(defineTool({
    name: 'net_doctor',
    description:
      'Find out which layer breaks when a site will not open: DNS, port, TLS handshake, HTTP, or the proxy in between. Returns a three-line verdict plus one concrete suggestion, and with verbose a per-layer table. Only opens outbound connections to the target you name: it reads no local files, writes nothing, needs no credentials, and sends nothing anywhere else. 中文触发词：打不开、连不上、为什么访问不了、网络诊断、DNS 解析失败、证书问题、代理是不是坏了。',
    parameters: {
      target: {
        type: 'string',
        required: true,
        description: 'Host or URL, for example example.com, https://api.github.com/zen, or 1.1.1.1:443.',
      },
      proxy: {
        type: 'string',
        description: 'Optional HTTP proxy such as http://127.0.0.1:7890. When set, the same target is probed directly and through the proxy so a proxy fault is separated from a site fault. Only the proxy address you write is used; none is discovered or assumed.',
      },
      verbose: {
        type: 'boolean',
        description: 'Return the full per-layer table instead of the three-line verdict.',
      },
      timeoutMs: {
        type: 'number',
        description: 'Per-layer timeout in milliseconds. Defaults to 6000, clamped to 1000-20000.',
      },
      detectProxy: {
        type: 'boolean',
        description: 'Auto-detect a local HTTP proxy (env vars, then common local ports) and compare direct vs proxy. Defaults to true; set false to probe only the direct path.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          report: { type: 'string' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.report }],
    },
    async execute(args) {
      return { report: await diagnose(args) };
    },
  }));
}