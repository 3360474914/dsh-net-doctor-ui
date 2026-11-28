// 虚拟环境验收：模拟 DSH 加载插件、注册工具、按用户口吻调用
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

const fails = [];
const warns = [];
const ok = (cond, msg) => { if (!cond) fails.push(msg); };

function section(t) { console.log('\n== ' + t + ' =='); }

// ---------- 1. 包与元数据 ----------
section('1 包结构与元数据');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
ok(pkg.type === 'module', 'package.json 缺 type=module');
ok(pkg.exports?.['.'] === './index.js', 'exports["."] 不是 ./index.js');
ok(pkg.exports?.['./icon'] === './icon.svg', 'exports["./icon"] 缺失');
ok(!!pkg.dsh?.bundle?.patch, 'dsh.bundle.patch 缺失');
ok(fs.existsSync(path.join(ROOT, pkg.dsh.bundle.patch)), 'patch 文件不存在');
const declared = new Set(Array.isArray(pkg.files) ? pkg.files : []);
const mustShip = ['index.js', 'lib/probe.js', 'cordis.patch.yml', 'icon.svg', 'README.md', 'locale/*.json', 'docs'];
for (const f of mustShip) ok(declared.has(f), `files 未声明必要项: ${f}`);
console.log('文件清单:', [...declared].join(', '));

for (const loc of ['locale/en.json', 'locale/zh.json']) {
  const j = JSON.parse(fs.readFileSync(path.join(ROOT, loc), 'utf8'));
  ok(typeof j?.meta?.title === 'string' && j.meta.title.length > 0, `${loc} 缺 meta.title`);
  ok(typeof j?.meta?.description === 'string' && j.meta.description.length > 0, `${loc} 缺 meta.description`);
  ok(typeof j?.meta?.detail === 'string', `${loc} 缺 meta.detail`);
  if (j?.meta?.detail) ok(fs.existsSync(path.join(ROOT, j.meta.detail)), `${loc} 指向的 detail 文件不存在`);
}

const svg = fs.readFileSync(path.join(ROOT, 'icon.svg'), 'utf8');
ok(svg.trimStart().startsWith('<svg'), 'icon.svg 不是合法 SVG 开头');
ok(Buffer.byteLength(svg) < 256 * 1024, 'icon.svg 超过 256KiB');

const patch = fs.readFileSync(path.join(ROOT, pkg.dsh.bundle.patch), 'utf8');
ok(patch.includes(pkg.name), 'cordis.patch.yml 未引用包名 ' + pkg.name);
ok(/id:\s*[\w-]+/.test(patch), 'cordis.patch.yml 缺 id');

// ---------- 2. 无个人信息 / 无隐私风险 ----------
section('2 隐私与个人信息扫描');
const srcFiles = ['index.js', 'lib/probe.js', 'README.md', 'docs/DETAIL.md', 'locale/en.json', 'locale/zh.json', 'test/run.mjs'];
const personal = [/33604/, /tokenrhythm/i, /D:\\Dsh-work/i, /C:\\Users/i, /sk-[A-Za-z0-9]{10,}/, /ghp_[A-Za-z0-9]{10,}/, /589116/];
for (const f of srcFiles) {
  const t = fs.readFileSync(path.join(ROOT, f), 'utf8');
  for (const re of personal) if (re.test(t)) fails.push(`${f} 命中疑似个人信息 ${re}`);
  if (/process\.env\.\w+/.test(t) && f !== 'test/run.mjs') warns.push(`${f} 读取了环境变量`);
}
const code = fs.readFileSync(path.join(ROOT, 'lib/probe.js'), 'utf8') + fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8');
ok(!/child_process|execSync|spawn\(/.test(code), '代码里出现子进程调用');
ok(!/\.writeFile|createWriteStream|appendFile/.test(code), '代码里出现写文件');
ok(!/fetch\(|axios|undici/.test(code), '代码里出现 fetch 类调用（应只用 net/tls/http）');
for (const host of [...code.matchAll(/https?:\/\/([a-z0-9.-]+)/gi)].map(m => m[1])) {
  if (!['127.0.0.1', 'localhost'].includes(host) && !/^\$\{/.test(host)) warns.push('代码内出现常量外部地址: ' + host);
}
console.log('隐私扫描完成');

// ---------- 3. 跨平台 ----------
section('3 跨平台检查');
ok(!/\\\\|\\\\\\\\/.test(code), '代码中出现反斜杠硬编码路径');
ok(!/process\.platform/.test(code), '代码按平台分支（本插件不应需要）');
const deps = { ...(pkg.dependencies || {}), ...(pkg.optionalDependencies || {}) };
ok(Object.keys(deps).length === 0, '声明了运行时依赖，破坏零依赖跨平台: ' + JSON.stringify(deps));
console.log('运行时依赖:', Object.keys(deps).length === 0 ? '无（仅 Node 内置）' : deps);

// ---------- 4. 模拟 DSH 加载 ----------
section('4 模拟加载与工具注册');
const mod = await import(pathToFileURL(path.join(ROOT, 'index.js')).href);
ok(typeof mod.apply === 'function', 'index.js 未导出 apply()');
ok(Array.isArray(mod.inject) && mod.inject.includes('tools'), 'inject 未声明 tools');
if (mod.Config !== undefined) warns.push('导出了 Config：请确认已在真实 Loader 下激活通过（本项目曾因 Config 校验失败而无法激活）');
ok(typeof mod.name === 'string' && mod.name.startsWith('net-doctor'), 'name 导出缺失或不是 net-doctor*');

let captured = null;
let capturedCmd = null;
const ctx = {
  tools: { register: (def) => { captured = def; return () => {}; } },
  commands: { register: (def) => { capturedCmd = def; return () => {}; } },
};
mod.apply(ctx, { defaultTimeoutMs: 6000 });
ok(!!captured, 'apply 未注册任何工具');
if (capturedCmd) {
  ok(capturedCmd.name === 'netd', '命令名不是 netd');
  ok(typeof capturedCmd.handler === 'function', '命令缺 handler');
} else {
  warns.push('未注册任何人用命令（AI 版本属预期，简洁版/界面版属异常）');
}
ok(captured?.name === 'net_doctor', '注册的工具名不是 net_doctor');
ok(captured?.parameters?.target?.required === true, 'target 未标记 required');
ok(typeof captured?.execute === 'function', '工具缺 execute');
console.log('注册工具:', captured?.name, '参数:', Object.keys(captured?.parameters || {}).join(' / '));

// ---------- 5. 按新手口吻调用 ----------
section('5 调用验收（新手视角）');
const cases = [
  { args: { target: 'example.com' }, name: '最简单用法' },
  { args: { target: 'https://api.github.com/zen', proxy: 'http://127.0.0.1:9' }, name: '带代理（代理故意写错端口）' },
  { args: { target: 'https://example.com', verbose: true }, name: '详细模式' },
  { args: { target: '' }, name: '空目标（应给出可读错误）', expectFriendly: true },
  { args: { target: 'http://[::1]:9' }, name: 'IPv6 字面量' },
];

for (const c of cases) {
  try {
    const raw = await captured.execute(c.args);
    const out = typeof raw === 'string' ? raw : (raw && typeof raw.report === 'string' ? raw.report : JSON.stringify(raw));
    const lines = String(out).split('\n');
    console.log(`\n[${c.name}] 行数=${lines.length}\n${lines.slice(0, 5).join('\n')}`);
    if (c.expectThrow) fails.push(`${c.name}: 期望报错但正常返回`);
    if (c.expectFriendly) ok(/无法诊断/.test(String(out)) && /建议[：:]/.test(String(out)), `${c.name}: 未给出友好错误与建议`);
    if (!c.expectThrow && !c.expectFriendly) {
      ok(typeof out === 'string' && out.length > 20, `${c.name}: 输出过短`);
      if (!c.args.verbose) {
        ok(lines.length <= 6, `${c.name}: 默认输出超过 6 行（新手不友好）`);
        ok(/^结论[：:]/.test(lines[1] || ''), `${c.name}: 第二行不是结论`);
        ok(/^建议[：:]/.test(lines.at(-1) || ''), `${c.name}: 最后一行不是建议`);
      } else {
        ok(out.includes('| 层 | 结果 | 耗时 |'), `${c.name}: 详细模式缺逐层表`);
      }
    }
  } catch (e) {
    if (c.expectThrow) console.log(`\n[${c.name}] 按预期报错: ${e.message}`);
    else fails.push(`${c.name}: 抛出异常 ${e.message}`);
  }
}

// ---------- 5.3 命令路径验收 ----------
section('5.3 /netd 命令');
if (!capturedCmd) { console.log('（本变体无命令入口，跳过）'); } else {
  const r1 = await capturedCmd.handler({ rawInput: '' });
  ok(r1?.kind === 'error' && /用法/.test(r1.text || ''), '/netd 空参数未给出用法提示');
  const r2 = await capturedCmd.handler({ rawInput: 'example.com' });
  ok(r2?.kind === 'success' && /结论[：:]/.test(r2.text || ''), '/netd example.com 未返回结论');
  console.log('\n[/netd example.com]\n' + String(r2.text).split('\n').slice(0, 3).join('\n'));
  const r3 = await capturedCmd.handler({ rawInput: 'example.com --proxy http://127.0.0.1:9' });
  ok(r3?.kind === 'success' && /代理/.test(r3.text || ''), '/netd --proxy 未体现代理对比');
}

// ---------- 6. 结论 ----------
section('6 验收结论');
if (warns.length) { console.log('提醒:'); for (const w of warns) console.log('  - ' + w); }
if (fails.length) {
  console.log('未通过 ' + fails.length + ' 项:');
  for (const f of fails) console.log('  ✗ ' + f);
  process.exit(1);
}
console.log('全部通过（' + warns.length + ' 条提醒）');
