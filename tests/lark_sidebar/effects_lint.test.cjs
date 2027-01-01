// 卸载约定的静态检查（node --test）：sidebar.js 的副作用只能经 createEffects 登记器创建。
// 规则见 lark_sidebar/README.md「卸载约定」。由 tests/test_lark_sidebar_js.py 与 pre-commit 调用。
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const SIDEBAR = path.join(__dirname, '..', '..', 'lark_sidebar', 'sidebar.js');

// 例外（行内 `fx-allow: 原因`）的数量固定在这里：新增或删除例外都要改这个数，评审能在 diff 里看到
const EXPECTED_ALLOWS = 8;

const RULES = [
  { id: 'addEventListener', re: /\.addEventListener\s*\(/ },
  { id: 'timer', re: /(^|[^.\w$])(setTimeout|setInterval|requestAnimationFrame)\s*\(/ },
  { id: 'timer', re: /\b(win|window|globalThis|self)\s*\.\s*(setTimeout|setInterval|requestAnimationFrame)\s*\(/ },
  { id: 'observer', re: /\bnew\s+(?:[\w$]+\s*\.\s*)*(MutationObserver|ResizeObserver|IntersectionObserver|PerformanceObserver)\b/ },
  {
    id: 'insert-into-document',
    re: /\b(document|doc|body|head)\b[\w$.()]*\.\s*(appendChild|insertBefore|append|prepend|replaceChildren|insertAdjacent\w+)\s*\(/,
  },
  { id: 'fetch', re: /\b(win|window|globalThis|self)\s*\.\s*fetch\s*\(/ },
];

const ALLOW_RE = /fx-allow:\s*(\S.*)$/;

// 去掉字符串与行尾注释后再匹配，避免注释或文案里的字样误报
function codeOf(line) {
  let out = '';
  let quote = '';
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      if (c === '\\') { i++; continue; }
      if (c === quote) { quote = ''; out += c; }
      continue;
    }
    if (c === '/' && line[i + 1] === '/') break;
    if (c === '\'' || c === '"' || c === '`') { quote = c; out += c; continue; }
    out += c;
  }
  return out;
}

/*
 * 扫描源码，返回 { violations, allows, registryLines }。
 * 登记器实现位于 `// fx-registry:begin` 与 `// fx-registry:end` 之间，不检查；块注释行（以 * 开头）不检查。
 */
function lintEffects(source) {
  const lines = source.split('\n');
  const violations = [];
  const allows = [];
  let inRegistry = false;
  let registryBlocks = 0;
  let registryLines = 0;
  lines.forEach((line, idx) => {
    const trimmed = line.trim();
    if (trimmed === '// fx-registry:begin') { inRegistry = true; registryBlocks++; return; }
    if (trimmed === '// fx-registry:end') { inRegistry = false; return; }
    if (inRegistry) { registryLines++; return; }
    if (trimmed.startsWith('*') || trimmed.startsWith('/*')) return;
    const code = codeOf(line);
    const hits = RULES.filter((r) => r.re.test(code)).map((r) => r.id);
    if (!hits.length) return;
    const allow = ALLOW_RE.exec(line);
    const entry = { line: idx + 1, rules: [...new Set(hits)], text: trimmed };
    if (allow) allows.push(Object.assign(entry, { reason: allow[1].trim() }));
    else violations.push(entry);
  });
  return { violations, allows, registryBlocks, registryLines, unclosed: inRegistry };
}

test('lint rules catch every kind of direct side effect and honour fx-allow', () => {
  const sample = [
    "doc.addEventListener('click', fn, true);",
    'win.setInterval(tick, 400);',
    'setTimeout(fn, 10);',
    'window.requestAnimationFrame(fn);',
    'new win.MutationObserver(cb).observe(doc.body, {});',
    'new ResizeObserver(cb);',
    'doc.body.appendChild(node);',
    'document.head.insertBefore(style, null);',
    'scriptParent(doc).appendChild(script);',
    'win.fetch(url);',
    "node.addEventListener('error', fn); // fx-allow: 自有节点",
    'fx.timeout(fn, 10);', // 经登记器：不报
    'deps.setTimeout(fn, 10);', // 依赖注入（由调用方传入登记器）：不报
    "var hint = 'doc.body.appendChild(x)';", // 字符串：不报
    '// win.setTimeout(fn) 注释：不报',
    '// fx-registry:begin',
    'win.setTimeout(fn, 1);',
    '// fx-registry:end',
  ].join('\n');
  const res = lintEffects(sample);
  assert.deepEqual(res.violations.map((v) => v.line), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.deepEqual(res.allows.map((a) => [a.line, a.reason]), [[11, '自有节点']]);
  assert.equal(res.registryBlocks, 1);
  assert.equal(res.registryLines, 1);
  // 没有写原因的 fx-allow 不算放行
  assert.equal(lintEffects("doc.addEventListener('x', f); // fx-allow:").violations.length, 1);
});

test('sidebar.js creates side effects only through the effects registry', (t) => {
  const res = lintEffects(fs.readFileSync(SIDEBAR, 'utf8'));
  assert.equal(res.registryBlocks, 1, '登记器实现必须且只能有一段 fx-registry:begin / end');
  assert.equal(res.unclosed, false, 'fx-registry:begin 缺少对应的 fx-registry:end');
  assert.ok(res.registryLines > 0);
  const report = res.violations.map((v) => `  sidebar.js:${v.line} [${v.rules.join(',')}] ${v.text}`).join('\n');
  assert.equal(res.violations.length, 0,
    '以下副作用没有经 createEffects 登记器（改用 fx.listen / fx.timeout / fx.interval / fx.frame / fx.observe / ' +
    'fx.mount / fx.fetch；确属例外时在同一行写 `fx-allow: 原因`）：\n' + report);
  t.diagnostic(`卸载约定例外 ${res.allows.length} 处：`);
  res.allows.forEach((a) => t.diagnostic(`  sidebar.js:${a.line} [${a.rules.join(',')}] ${a.reason}`));
  assert.equal(res.allows.length, EXPECTED_ALLOWS,
    `fx-allow 例外数量变为 ${res.allows.length}（预期 ${EXPECTED_ALLOWS}）：确认新例外必要后同步修改 EXPECTED_ALLOWS`);
});

module.exports = { lintEffects };
