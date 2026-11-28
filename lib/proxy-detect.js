// 代理环境识别：全部只连 127.0.0.1 与本机环境变量，不访问任何外部服务。
import net from 'node:net';

// 常见本地代理端口（Clash / Clash Verge / V2Ray / Shadowsocks / Surge / mihomo）
const LOCAL_PROXY_PORTS = [7890, 7897, 7891, 10808, 10809, 1080, 6152, 8889, 17891, 2080];

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '0.0.0.0']);

export function proxyHostIsLocal(proxy) {
  try {
    const u = new URL(proxy);
    return LOOPBACK.has(u.hostname);
  } catch {
    return false;
  }
}

function canConnect(host, port, ms) {
  return new Promise((resolve) => {
    const sock = net.connect({ host, port });
    const done = (ok) => {
      sock.removeAllListeners();
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(ms, () => done(false));
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
  });
}

/** 环境变量里声明了代理吗（只读环境变量，不联网）。 */
export function readEnvProxy(env = process.env) {
  const raw = env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy || env.ALL_PROXY || env.all_proxy;
  if (!raw) return null;
  const url = /^socks/i.test(raw) ? raw : raw.includes('://') ? raw : `http://${raw}`;
  return { url, source: 'env' };
}

/** 扫本机常见代理端口，返回第一个可连的 HTTP 代理地址。 */
export async function detectLocalProxy(ms = 250) {
  const results = await Promise.all(LOCAL_PROXY_PORTS.map((port) => canConnect('127.0.0.1', port, ms).then((ok) => (ok ? port : null))));
  const port = results.find(Boolean);
  return port ? { url: `http://127.0.0.1:${port}`, port, source: 'local-port' } : null;
}

/**
 * 对照点探测：拿一个"国内通常直连不通"的地址试连。
 * 它的作用不是武断判定 TUN，而是给结论加一个参照系：
 * - 对照点通 + 目标通 → 可能开着 TUN，此"直连"未必真直连
 * - 对照点通 + 目标不通 → 目标是单独被阻断，不是全局断网
 * - 对照点不通 → 无法判断，不输出任何猜测
 */
export async function detectControlPoint(ms = 1500, control = { host: 'www.google.com', port: 443 }) {
  const controlOk = await canConnect(control.host, control.port, ms);
  return { controlOk, control: `${control.host}:${control.port}`, ms };
}