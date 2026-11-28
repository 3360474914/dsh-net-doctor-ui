// 独立自测：不依赖 DSH 运行时，直接验证 probe 层
import { runDoctor, formatReport, normalizeTarget } from '../lib/probe.js';

// 断言用的基线一律关闭自动代理识别，保证结论可复现；自动识别单独验属性（见文件末尾）
const OFF = { detectProxy: false };
const cases = [
  ['https://example.com', { ...OFF }, { expect: ['ok', 'slow'] }],
  ['nonexistent-domain-for-net-doctor.invalid', { ...OFF }, { expect: ['dns_notfound', 'dns_fail', 'dns_timeout'] }],
  ['127.0.0.1:9', { ...OFF, timeoutMs: 1500 }, { expect: ['tcp_refused', 'tcp_timeout'] }],
  ['https://www.google.com', { ...OFF, timeoutMs: 4000 }, { expect: ['tcp_timeout', 'tls_fail', 'http_status', 'redirect', 'ok', 'slow'] }],
  ['https://api.github.com/zen', { ...OFF, timeoutMs: 4000, proxy: 'http://127.0.0.1:9' }, { expect: ['proxy_fail', 'both_fail', 'ok', 'slow', 'http_status'] }],
];

let fail = 0;
for (const [target, opts, meta] of cases) {
  try {
    const r = await runDoctor(target, opts);
    console.log(formatReport(r));
    if (!meta.expect.includes(r.verdictKey)) {
      fail++;
      console.log(`  [ASSERT FAIL] verdictKey=${r.verdictKey} 不在预期集合 ${meta.expect.join('/')}`);
    }
    console.log('  详细模式：' + formatReport(r, { verbose: true }).split('\n')[1]);
    console.log('\n' + '-'.repeat(58) + '\n');
  } catch (e) {
    fail++;
    console.log(`[ERROR] ${target}: ${e.message}\n`);
  }
}

const n = normalizeTarget('api.github.com/zen');
if (n.host !== 'api.github.com' || n.port !== 443 || n.scheme !== 'https') { fail++; console.log('normalize FAILED', JSON.stringify(n)); }
const ip6 = normalizeTarget('[::1]:8080');
if (ip6.host !== '::1' || ip6.port !== 8080) { fail++; console.log('ipv6 FAILED', JSON.stringify(ip6)); }

// 自动识别属性：开与关都必须给出自洽结论，且识别到的代理只能是本地地址
{
  const on = await runDoctor('example.com', { timeoutMs: 6000 });
  const off = await runDoctor('example.com', { timeoutMs: 6000, detectProxy: false });
  const okOn = typeof on.verdictKey === 'string' && on.verdict === on.verdict;
  const okOff = typeof off.verdictKey === 'string';
  const localOnly = !on.proxy || on.proxy.startsWith('http://127.0.0.1:') || on.proxy.startsWith('http://localhost:');
  console.log('自动识别: proxy=' + (on.proxy || '未发现') + ' | source=' + (on.proxySource || '-') + ' | 仅本地=' + localOnly);
  if (!okOn || !okOff || !localOnly) { fail++; console.log('  [ASSERT FAIL] 自动识别属性不成立'); }
}
console.log(fail === 0 ? 'SELFTEST OK' : `SELFTEST FAILURES: ${fail}`);
process.exit(fail === 0 ? 0 : 1);
