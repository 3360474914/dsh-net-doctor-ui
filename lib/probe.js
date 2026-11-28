// net-doctor core: 纯 Node 内置模块，无外部依赖，可独立测试
import dns from 'node:dns/promises';
import net from 'node:net';
import tls from 'node:tls';
import http from 'node:http';
import https from 'node:https';
import { readEnvProxy, detectLocalProxy, detectControlPoint, proxyHostIsLocal } from './proxy-detect.js';

const DEFAULT_TIMEOUT = 6000;

export function normalizeTarget(raw) {
  const s = String(raw || '').trim();
  if (!s) throw new Error('target 不能为空');
  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(s);
  const withScheme = hasScheme ? s : `https://${s}`;
  const u = new URL(withScheme);
  const scheme = u.protocol.replace(':', '');
  const port = u.port ? Number(u.port) : (scheme === 'http' ? 80 : scheme === 'https' ? 443 : 443);
  const bracketed = u.hostname;
  const host = bracketed.startsWith('[') && bracketed.endsWith(']') ? bracketed.slice(1, -1) : bracketed;
  return { input: s, scheme, host, hostDisplay: bracketed, port, path: u.pathname + u.search, href: u.href };
}

async function withTimeout(promise, ms, label) {
  let timer;
  const guarded = promise.then(v => v, e => { throw e; });
  guarded.catch(() => {}); // 避免超时后原 promise 迟到 reject 变成未捕获拒绝
  const guard = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} 超时 ${ms}ms`)), ms);
  });
  try { return await Promise.race([guarded, guard]); } finally { clearTimeout(timer); }
}

export async function resolveDns(host, ms = DEFAULT_TIMEOUT) {
  const out = { host, a: [], aaaa: [], cname: [], error: null, ms: 0, server: 'system', isIP: false };
  if (net.isIP(host)) {
    out.isIP = true;
    out.a = net.isIP(host) === 4 ? [host] : [];
    out.aaaa = net.isIP(host) === 6 ? [host] : [];
    out.server = 'literal';
    return out;
  }
  // 先用系统解析器：ENOTFOUND 能准确区分"域名不存在"与"DNS 服务器不可达"
  const t0 = Date.now();
  try {
    const res = await withTimeout(dns.lookup(host, { all: true }), ms, 'DNS');
    for (const r of res) (r.family === 6 ? out.aaaa : out.a).push(r.address);
    out.ms = Date.now() - t0;
    return out;
  } catch (e) {
    out.error = e.code || e.message;
  }
  if (out.error === 'ENOTFOUND' || out.error === 'EAI_AGAIN') { out.ms = Date.now() - t0; return out; }
  for (const server of ['223.5.5.5', '1.1.1.1']) {
    const r = new dns.Resolver({ timeout: ms, tries: 1 });
    r.setServers([server]);
    try {
      const [a, aaaa] = await withTimeout(Promise.all([
        r.resolve4(host).catch(e => (e.code === 'ENODATA' ? [] : Promise.reject(e))),
        r.resolve6(host).catch(() => []),
      ]), ms, 'DNS');
      out.a = a; out.aaaa = aaaa; out.server = server; out.error = null;
      out.ms = Date.now() - t0;
      return out;
    } catch (e) {
      out.error = e.code || e.message;
    }
  }
  out.ms = Date.now() - t0;
  return out;
}

export function tcpConnect(host, port, ms = DEFAULT_TIMEOUT) {
  const t0 = Date.now();
  return new Promise(resolve => {
    const sock = net.connect({ host, port });
    let settled = false;
    const done = payload => { if (!settled) { settled = true; sock.destroy(); resolve(payload); } };
    sock.setTimeout(ms);
    sock.once('connect', () => done({ ok: true, ms: Date.now() - t0 }));
    sock.once('timeout', () => done({ ok: false, ms: Date.now() - t0, error: 'TIMEOUT' }));
    sock.once('error', e => done({ ok: false, ms: Date.now() - t0, error: e.code || e.message }));
  });
}

export function tlsHandshake(host, port, ms = DEFAULT_TIMEOUT, servername = host) {
  const t0 = Date.now();
  return new Promise(resolve => {
    let settled = false;
    const sock = tls.connect({ host, port, servername, rejectUnauthorized: false, ALPNProtocols: ['http/1.1'] });
    const done = payload => { if (!settled) { settled = true; sock.destroy(); resolve(payload); } };
    sock.setTimeout(ms);
    sock.once('secureConnect', () => {
      const c = sock.getPeerCertificate() || {};
      const validTo = c.valid_to ? new Date(c.valid_to) : null;
      done({
        ok: true, ms: Date.now() - t0,
        protocol: sock.getProtocol(), cipher: (sock.getCipher() || {}).name,
        authorized: sock.authorized, authError: sock.authorizationError || null,
        subject: c.subject ? c.subject.CN : null,
        issuer: c.issuer ? (c.issuer.O || c.issuer.CN) : null,
        validTo: validTo ? validTo.toISOString().slice(0, 10) : null,
        daysLeft: validTo ? Math.round((validTo - Date.now()) / 86400000) : null,
        altNames: c.subjectaltname || null,
      });
    });
    sock.once('timeout', () => done({ ok: false, ms: Date.now() - t0, error: 'TIMEOUT' }));
    sock.once('error', e => done({ ok: false, ms: Date.now() - t0, error: e.code || e.message }));
  });
}

export function httpProbe(target, ms = DEFAULT_TIMEOUT, proxy) {
  const t0 = Date.now();
  const isHttps = target.scheme === 'https';
  const mod = isHttps ? https : http;
  const baseOptions = { method: 'GET', timeout: ms, headers: { 'user-agent': 'dsh-net-doctor/1.0', accept: '*/*' } };
  if (isHttps) baseOptions.rejectUnauthorized = false;

  let settle = () => {};
  const out = new Promise(resolve => { settle = resolve; });
  const done = payload => settle({ ...payload, ms: payload.ms ?? (Date.now() - t0) });

  if (!proxy) {
    const req = mod.request(target.href, baseOptions, res => {
      res.resume();
      res.on('end', () => done({ ok: true, status: res.statusCode, server: res.headers.server || null, location: res.headers.location || null, len: res.headers['content-length'] || null }));
    });
    req.setTimeout(ms, () => req.destroy(new Error('TIMEOUT')));
    req.on('error', e => done({ ok: false, error: e.code || e.message }));
    req.end();
    return out;
  }

  // 代理模式：只建立 CONNECT 隧道，外层 req 不创建，避免悬挂请求对象
  const pu = new URL(proxy);
  const connectReq = http.request({
    host: pu.hostname, port: Number(pu.port || 80), method: 'CONNECT',
    path: `${target.hostDisplay || target.host}:${target.port}`, timeout: ms,
    headers: pu.username ? { 'proxy-authorization': 'Basic ' + Buffer.from(`${decodeURIComponent(pu.username)}:${decodeURIComponent(pu.password || '')}`).toString('base64') } : {},
  });
  connectReq.on('connect', (res, socket) => {
    if (res.statusCode !== 200) {
      socket.destroy();
      done({ ok: false, error: `PROXY_CONNECT_${res.statusCode}`, viaProxy: true });
      return;
    }
    socket.setTimeout(ms, () => socket.destroy(new Error('TIMEOUT')));
    socket.on('error', e => done({ ok: false, error: `TUNNEL_${e.code || e.message}`, viaProxy: true }));
    const opts = {
      ...baseOptions, host: target.host, port: target.port, path: target.path || '/',
      createConnection: () => (isHttps ? tls.connect({ socket, servername: target.host, rejectUnauthorized: false }) : socket),
    };
    const inner = (isHttps ? https : http).request(opts, res2 => {
      res2.resume();
      res2.on('end', () => done({ ok: true, status: res2.statusCode, server: res2.headers.server || null, viaProxy: true }));
    });
    inner.setTimeout(ms, () => inner.destroy(new Error('TIMEOUT')));
    inner.on('error', e => done({ ok: false, error: e.code || e.message, viaProxy: true }));
    inner.end();
  });
  connectReq.on('timeout', () => { connectReq.destroy(); done({ ok: false, error: 'PROXY_TIMEOUT', viaProxy: true }); });
  connectReq.on('error', e => done({ ok: false, error: `PROXY_${e.code || e.message}`, viaProxy: true }));
  connectReq.end();
  return out;
}

// 判定：把各层结果翻成"问题在哪一层"
const ADVICE = {
  ok: '无需处理。',
  slow: '链路可用但偏慢：先换 DNS（如 1.1.1.1），再考虑换网络或代理节点。',
  dns_notfound: '域名不存在：检查拼写，确认不是内网域名，或换一个 DNS 再试。',
  dns_timeout: 'DNS 服务器没响应：换 DNS（1.1.1.1 / 8.8.8.8），或检查是否被本地 DNS 劫持。',
  dns_fail: '解析失败：先用别的设备试同一域名，确认是本机 DNS 问题还是域名本身问题。',
  tcp_timeout: '端口连不上：常见于被防火墙/运营商封、或需要走代理；先确认目标端口是否正确。',
  tcp_refused: '对端拒绝连接：服务没起、端口写错，或本机代理软件没启动。',
  tls_fail: 'TLS 握手失败：多由中间人解密代理、证书不受信、或 SNI 被干扰引起；关掉 SSL 拦截类软件再试。',
  redirect: '返回重定向：链路正常，只是该地址跳转到了别处，跟随 Location 再测一次即可。',
  http_status: '服务端返回错误：网络没问题，问题在服务端或你的权限/路径。',
  http_fail: '请求被中断：可能是连接被重置，换网络或用代理再试一次对比。',
  proxy_fail: '直连正常、代理失败：代理软件没启动、端口写错，或代理节点不可用。',
  proxy_saves: '直连不通但代理可用：问题在本机网络/运营商，继续走代理即可；想直连需换 DNS 或换网络。',
  both_fail: '直连与代理都不通：先确认代理软件是否在跑、端口是否对，再判断目标站点。',
};

export function diagnose(target, dns, tcp, tlsr, httpRes, proxyRes, env = {}) {
  const base = diagnoseDirect(target, dns, tcp, tlsr, httpRes);
  const findings = [...base.findings];
  const add = (level, layer, text) => findings.push({ level, layer, text });
  const notes = [];

  // 代理环境上下文：先讲清楚"这次结果在什么网络状态下测的"
  const controlOk = env.tun?.controlOk === true;
  const directOkEarly = ['ok', 'slow', 'redirect', 'http_status'].includes(base.verdictKey);
  if (controlOk && directOkEarly) {
    add('warn', 'ENV', `对照点 ${env.tun.control} 也可直连：若你已开 TUN/全局代理，此「直连」结果可能已被接管，不代表真实直连`);
    notes.push('对照点可直连');
  } else if (controlOk && !directOkEarly) {
    add('info', 'ENV', `对照点 ${env.tun.control} 可连通，但目标不通：是目标被单独阻断，不是全局断网`);
    notes.push('目标被单独阻断');
  }
  if (env.proxy && env.proxySource && env.proxySource !== 'user') {
    add('ok', 'ENV', `已自动使用本机代理 ${env.proxy} 做对照（来源：${env.proxySource === 'env' ? '环境变量' : '本机端口扫描'}）`);
    notes.push(`代理 ${env.proxy}`);
  }

  const directOk = ['ok', 'slow', 'redirect', 'http_status'].includes(base.verdictKey);
  let out = { ...base, findings, envNotes: notes };

  if (proxyRes) {
    if (proxyRes.ok) {
      add('ok', 'PROXY', `经代理返回 ${proxyRes.status}（${proxyRes.ms}ms）`);
      if (!directOk) {
        add('warn', 'PROXY', '直连失败但代理可通');
        out = {
          findings,
          verdict: '直连不通、经代理正常：问题在本机网络或链路上，代理可用',
          verdictKey: 'proxy_saves',
          layer: 'PROXY',
          advice: ADVICE.proxy_saves,
          envNotes: notes,
        };
      }
    } else {
      add('error', 'PROXY', `经代理失败（${proxyRes.error}，${proxyRes.ms}ms）`);
      if (directOk) {
        out = {
          findings,
          verdict: '直连正常、代理链路故障：问题在代理侧',
          verdictKey: 'proxy_fail',
          layer: 'PROXY',
          advice: ADVICE.proxy_fail,
          envNotes: notes,
        };
      } else {
        out = {
          findings,
          verdict: '直连与代理都不通：先确认代理软件与端口，再判断目标站点',
          verdictKey: 'both_fail',
          layer: 'PROXY',
          advice: ADVICE.both_fail,
          envNotes: notes,
        };
      }
    }
  }

  // TUN 情况下"直连正常"要加限定，别让人误以为真直连
  if (controlOk && ['ok', 'slow'].includes(out.verdictKey)) {
    out = {
      ...out,
      verdict: `${out.verdict}（若开着 TUN/全局代理，此"直连"可能是代理给的）`,
      advice: '对照点也可直连：如果你开着 TUN 或全局模式，先关掉再测一次，才能判断真实直连是否可用。',
    };
  }
  return out;
}

function diagnoseDirect(target, dns, tcp, tlsr, httpRes) {
  const findings = [];
  const add = (level, layer, text) => findings.push({ level, layer, text });

  if (dns.isIP) {
    add('ok', 'DNS', `目标是 IP 字面量，跳过解析（${dns.server}）`);
  } else if (dns.error && dns.a.length === 0 && dns.aaaa.length === 0) {
    const key = dns.error === 'ENOTFOUND' ? 'dns_notfound' : dns.error === 'EAI_AGAIN' ? 'dns_timeout' : 'dns_fail';
    const why = dns.error === 'ENOTFOUND' ? '域名不存在（ENOTFOUND）'
      : dns.error === 'EAI_AGAIN' ? '解析超时（EAI_AGAIN，DNS 服务器无响应）'
        : `解析失败（${dns.error}）`;
    add('error', 'DNS', why);
    return { findings, verdict: 'DNS 层故障：' + why, verdictKey: key, layer: 'DNS', advice: ADVICE[key] };
  } else if (dns.a.length + dns.aaaa.length > 0) {
    add('ok', 'DNS', `解析到 ${[...dns.a, ...dns.aaaa].slice(0, 4).join(', ')}（${dns.server}，${dns.ms}ms）`);
  }
  if (!tcp.ok) {
    const key = tcp.error === 'TIMEOUT' ? 'tcp_timeout' : 'tcp_refused';
    add('error', 'TCP', `连接 ${target.host}:${target.port} 失败（${tcp.error}，${tcp.ms}ms）`);
    return {
      findings,
      verdict: key === 'tcp_timeout' ? 'TCP 层超时：丢包、防火墙或端口被封' : `TCP 层拒绝：${tcp.error}`,
      verdictKey: key, layer: 'TCP', advice: ADVICE[key],
    };
  }
  add('ok', 'TCP', `${target.port} 可连（${tcp.ms}ms）`);

  if (target.scheme === 'https') {
    if (!tlsr.ok) {
      add('error', 'TLS', `握手失败（${tlsr.error}）`);
      return { findings, verdict: 'TLS 层故障：SNI 不匹配、证书问题或被中间盒重置', verdictKey: 'tls_fail', layer: 'TLS', advice: ADVICE.tls_fail };
    }
    add('ok', 'TLS', `${tlsr.protocol} / ${tlsr.cipher}，证书 ${tlsr.daysLeft} 天后到期`);
    if (tlsr.authError) add('warn', 'TLS', `证书校验未通过：${tlsr.authError}`);
    if (typeof tlsr.daysLeft === 'number' && tlsr.daysLeft < 15) add('warn', 'TLS', `证书即将过期（${tlsr.validTo}）`);
  }

  let verdict, verdictKey, advice;
  if (!httpRes.ok) {
    add('error', 'HTTP', `请求失败（${httpRes.error}）`);
    verdict = 'HTTP 层失败：响应被重置，或需要特定 Host/SNI';
    verdictKey = 'http_fail'; advice = ADVICE.http_fail;
  } else if (httpRes.status >= 300 && httpRes.status < 400) {
    add('warn', 'HTTP', `HTTP ${httpRes.status} → ${httpRes.location || '（无 Location）'}（未跟随重定向）`);
    verdict = '链路正常，返回重定向（未跟随）';
    verdictKey = 'redirect'; advice = ADVICE.redirect;
  } else {
    const healthy = httpRes.status < 300 || [401, 403, 404, 405].includes(httpRes.status);
    add(healthy ? 'ok' : 'warn', 'HTTP', `HTTP ${httpRes.status}（${httpRes.ms}ms${httpRes.server ? '，server=' + httpRes.server : ''}）`);
    const slowest = Math.max(dns.ms, tcp.ms, tlsr.ok ? tlsr.ms : 0);
    if (healthy) {
      const slow = slowest > 1500;
      verdict = slow ? '链路可达但偏慢' : '全链路正常';
      verdictKey = slow ? 'slow' : 'ok'; advice = slow ? ADVICE.slow : ADVICE.ok;
    } else {
      verdict = `服务端返回 ${httpRes.status}`;
      verdictKey = 'http_status'; advice = ADVICE.http_status;
    }
  }

  const layer = ['ok', 'slow'].includes(verdictKey) ? 'none'
    : verdictKey === 'http_status' || verdictKey === 'redirect' ? 'HTTP'
      : verdictKey === 'http_fail' ? 'HTTP' : 'HTTP';
  return { findings, verdict, verdictKey, layer, advice };
}

export async function runDoctor(rawTarget, opts = {}) {
  const target = normalizeTarget(rawTarget);
  const ms = Math.min(Math.max(Number(opts.timeoutMs) || DEFAULT_TIMEOUT, 1000), 20000);

  // 代理环境：显式传入优先；否则（detectProxy !== false）自动识别本机代理
  let proxy = opts.proxy || null;
  let proxySource = proxy ? 'user' : null;
  if (!proxy && opts.detectProxy !== false) {
    const env = readEnvProxy();
    const local = env && proxyHostIsLocal(env.url) ? env : await detectLocalProxy();
    if (local) { proxy = local.url; proxySource = local.source; }
  }
  // TUN/透明代理识别只对未显式指定代理时做
  const tun = opts.detectProxy === false ? { controlOk: false } : await detectControlPoint(Math.min(ms, 1500));

  const dnsr = await resolveDns(target.host, ms);
  const tcp = await tcpConnect(target.host, target.port, ms);
  const tlsr = tcp.ok && target.scheme === 'https' ? await tlsHandshake(target.host, target.port, ms) : { ok: false, skipped: true };
  const httpRes = tcp.ok ? await httpProbe(target, ms) : { ok: false, error: 'TCP_FAILED' };
  const proxyRes = proxy ? await httpProbe(target, ms, proxy) : null;
  const diag = diagnose(target, dnsr, tcp, tlsr, httpRes, proxyRes, { proxy, proxySource, tun });
  return { target, dns: dnsr, tcp, tls: tlsr, http: httpRes, viaProxy: proxyRes, proxy, proxySource, tun, ...diag };
}

const EMOJI = { ok: '✅', slow: '🟡', redirect: '🟡', http_status: '🟡' };

// 默认：三行说完，给不懂网络的人看
export function formatReport(r, { verbose = false } = {}) {
  if (verbose) return formatVerbose(r);
  const L = [];
  const mark = EMOJI[r.verdictKey] || '❌';
  L.push(`${mark} ${r.target.input}`);
  L.push(`结论：${r.verdict}`);
  const parts = [];
  const dnsFailed = !r.dns.isIP && r.dns.error && !r.dns.a.length && !r.dns.aaaa.length;
  if (!r.dns.isIP) parts.push(dnsFailed ? 'DNS 失败' : `DNS ${r.dns.ms}ms`);
  if (!dnsFailed) {
    parts.push(`端口${r.tcp.ok ? '通' : '不通'}`);
    if (r.tcp.ok) {
      if (r.target.scheme === 'https' && !r.tls.skipped) parts.push(`加密握手${r.tls.ok ? '成功' : '失败'}`);
      parts.push(r.http.ok ? `服务端返回 ${r.http.status}` : '请求未完成');
    }
  }
  L.push(parts.join(' ｜ '));
  if (r.viaProxy) L.push(`代理对比：${r.viaProxy.ok ? '代理也通' : '代理不通（' + (r.viaProxy.error || '') + '）'}`);
  if (r.proxy && r.proxySource && r.proxySource !== 'user') L.push(`代理：自动识别 ${r.proxy}`);
  if (r.tun?.controlOk && ['ok', 'slow'].includes(r.verdictKey)) L.push('⚠ 对照点也可直连：若开着 TUN/全局代理，此"直连"可能不真实');
  L.push(`建议：${r.advice}`);
  return L.join('\n');
}

function formatVerbose(r) {
  const L = [];
  L.push(`# ${r.target.input}`);
  L.push('');
  L.push(`结论：**${r.verdict}**（故障层：${r.layer}）`);
  L.push('');
  L.push('| 层 | 结果 | 耗时 |');
  L.push('|---|---|---|');
  L.push(`| DNS | ${r.dns.isIP ? 'IP 直连' : (r.dns.error && !r.dns.a.length ? '失败 ' + r.dns.error : ([...r.dns.a, ...r.dns.aaaa].slice(0, 3).join(', ') || '-'))} | ${r.dns.ms}ms |`);
  L.push(`| TCP ${r.target.port} | ${r.tcp.ok ? '可连' : '失败 ' + r.tcp.error} | ${r.tcp.ms}ms |`);
  if (r.target.scheme === 'https') {
    L.push(`| TLS | ${r.tls.ok ? r.tls.protocol : '失败 ' + (r.tls.error || 'skipped')} | ${r.tls.ms || 0}ms |`);
  }
  L.push(`| HTTP | ${r.http.ok ? r.http.status : '失败 ' + r.http.error} | ${r.http.ms || 0}ms |`);
  if (r.viaProxy) L.push(`| 经代理 | ${r.viaProxy.ok ? r.viaProxy.status : '失败 ' + r.viaProxy.error} | ${r.viaProxy.ms}ms |`);
  L.push('');
  for (const f of r.findings) L.push(`- [${f.level}] ${f.layer}: ${f.text}`);
  L.push('');
  L.push(`建议：${r.advice}`);
  return L.join('\n');
}
