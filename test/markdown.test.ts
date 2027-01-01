import { describe, it, expect } from 'vitest';
// @ts-expect-error — plain-JS frontend module, no type declarations by design.
import { escHtml, markdownToHtml, parseInline, safeUrl } from '../public/markdown.js';

describe('escHtml', () => {
	it('escapes the five characters that matter inside an attribute', () => {
		expect(escHtml(`&<>"'`)).toBe('&amp;&lt;&gt;&quot;&#39;');
	});

	it('escapes & first so entities are not double-mangled', () => {
		expect(escHtml('&lt;')).toBe('&amp;lt;');
	});
});

/**
 * Regression: parseInline escaped only `&<>` and interpolated the raw link
 * target into `href="$2"`, so a quote in the target closed the attribute and
 * injected event handlers. Model output is untrusted — MCP tool results flow
 * straight into this renderer.
 */
describe('safeUrl', () => {
	it.each([
		'javascript:alert(1)',
		'JavaScript:alert(1)',
		'  javascript:alert(1)',
		'java\tscript:alert(1)',
		'java\nscript:alert(1)',
		'jav\u0000ascript:alert(1)',
		'data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==',
		'vbscript:msgbox(1)',
		'file:///etc/passwd',
	])('rejects dangerous target %j', (url) => {
		expect(safeUrl(url)).toBe('#');
	});

	it.each([
		'https://example.com/a',
		'http://example.com',
		'HTTPS://EXAMPLE.COM',
		'mailto:a@b.com',
		'tel:+15551234',
	])('allows safe absolute target %j', (url) => {
		expect(safeUrl(url)).toBe(url);
	});

	it.each(['/root/path', './rel', '../up', '#anchor', '?q=1', '//cdn.example.com/x', 'example.com/path'])(
		'allows schemeless target %j',
		(url) => {
			expect(safeUrl(url)).toBe(url);
		},
	);

	it('does not mistake a colon in a path for a scheme', () => {
		expect(safeUrl('example.com/a:b')).toBe('example.com/a:b');
	});

	it('rejects an empty or whitespace-only target', () => {
		expect(safeUrl('')).toBe('#');
		expect(safeUrl('   ')).toBe('#');
	});
});

describe('parseInline link XSS (regression)', () => {
	/** Attributes the renderer itself emits; anything else is injected. */
	const ALLOWED_ATTRS = new Set(['href', 'target', 'rel']);

	/** Every `name=` inside the rendered `<a …>` tag. */
	function tagAttrs(html: string): string[] {
		const tag = /<a\s([^>]*)>/.exec(html);
		return tag ? [...tag[1].matchAll(/([a-zA-Z-]+)\s*=/g)].map((m) => m[1].toLowerCase()) : [];
	}

	it('neutralises attribute breakout via a double quote', () => {
		const out = parseInline('[x](" onmouseover="alert(1)) rest');
		expect(tagAttrs(out).every((a) => ALLOWED_ATTRS.has(a))).toBe(true);
		expect(out).toContain('href="#"');
	});

	it('neutralises the autofocus/onfocus breakout payload', () => {
		const out = parseInline('[y](https://a.com" autofocus onfocus="alert(1))');
		expect(tagAttrs(out).every((a) => ALLOWED_ATTRS.has(a))).toBe(true);
		expect(out).toContain('href="#"');
	});

	it('rewrites a javascript: target to #', () => {
		const out = parseInline('[click](javascript:alert(document.domain))');
		expect(out).not.toContain('javascript:');
		expect(out).toContain('href="#"');
	});

	it('neutralises a single-quote breakout attempt', () => {
		const out = parseInline("[z](' onclick='alert(1))");
		expect(tagAttrs(out).every((a) => ALLOWED_ATTRS.has(a))).toBe(true);
		expect(out).toContain('href="#"');
	});

	it('emits no event-handler attribute for any known payload', () => {
		const payloads = [
			'[a](" onmouseover="alert(1))',
			"[b](' onclick='alert(1))",
			'[c](https://x.com" autofocus onfocus="alert(1))',
			'[d](javascript:alert(1))',
			'[e](JAVASCRIPT:alert(1))',
			'[f](data:text/html,<script>alert(1)</script>)',
		];
		for (const p of payloads) {
			const out = parseInline(p);
			expect(out, p).not.toMatch(/\bon[a-z]+\s*=/i);
			expect(out, p).not.toMatch(/javascript:/i);
		}
	});

	it('still renders a legitimate link correctly', () => {
		expect(parseInline('[Docs](https://example.com/docs)')).toBe(
			'<a href="https://example.com/docs" target="_blank" rel="noopener noreferrer">Docs</a>',
		);
	});

	it('keeps rel/target hardening on every rendered link', () => {
		const out = parseInline('[a](https://example.com)');
		expect(out).toContain('rel="noopener noreferrer"');
		expect(out).toContain('target="_blank"');
	});

	it('escapes raw HTML in surrounding text', () => {
		expect(parseInline('<img src=x onerror=alert(1)>')).not.toContain('<img');
	});
});

describe('parseInline formatting still works', () => {
	it('renders bold, italic, code, strike', () => {
		expect(parseInline('**b**')).toBe('<strong>b</strong>');
		expect(parseInline('*i*')).toBe('<em>i</em>');
		expect(parseInline('`c`')).toBe('<code>c</code>');
		expect(parseInline('~~s~~')).toBe('<del>s</del>');
	});

	it('does not italicise snake_case identifiers', () => {
		expect(parseInline('MY_CONST_NAME')).toBe('MY_CONST_NAME');
	});

	it('escapes markup inside inline code', () => {
		expect(parseInline('`<script>`')).toBe('<code>&lt;script&gt;</code>');
	});
});

describe('parseInline code spans and links', () => {
	it('leaves markup inside a code span alone', () => {
		expect(parseInline('call `__init__` or `a ** b ** c`')).toBe(
			'call <code>__init__</code> or <code>a ** b ** c</code>',
		);
	});

	it('links a bare URL, keeping underscores and leaving the full stop out', () => {
		const html = parseInline('See https://example.com/a_b_c.');
		expect(html).toContain('href="https://example.com/a_b_c"');
		expect(html.endsWith('</a>.')).toBe(true);
	});

	it('keeps brackets that belong to a link target', () => {
		expect(parseInline('[A](https://example.com/A_(b))')).toContain('href="https://example.com/A_(b)"');
	});

	it('cannot be tricked by a forged placeholder or one inside a target', () => {
		expect(parseInline('\u00000\u0000 `x`')).toBe('0 <code>x</code>');
		expect(parseInline('[y](`z`)')).toContain('href="#"');
	});

	it('escapes markup in every position', () => {
		const evil = '<img src=x onerror=alert(1)>';
		for (const text of [evil, `\`${evil}\``, `[${evil}](https://a.com)`, `| ${evil} |\n|---|\n| ${evil} |`, `- ${evil}`]) {
			expect(markdownToHtml(text)).not.toContain('<img');
		}
	});
});

describe('markdownToHtml', () => {
	it('renders a table, including a pipe inside a code span', () => {
		const html = markdownToHtml('| Plan | Price |\n|---|---:|\n| Plus | $9.99 |\n| `a|b` | 2 |');
		expect(html).toContain('<th>Plan</th><th>Price</th>');
		expect(html).toContain('<td>Plus</td><td>$9.99</td>');
		expect(html).toContain('<td><code>a|b</code></td><td>2</td>');
	});

	it('does not take a sentence with a pipe for a table', () => {
		expect(markdownToHtml('a | b\n\nc')).toBe('<p>a | b</p><p>c</p>');
	});

	// Each step used to become a list of its own, so every one was numbered 1.
	it('keeps one numbered list across blank lines and nested blocks', () => {
		const html = markdownToHtml('1. One\n\n2. Two\n\n   ```js\n   let a;\n   ```\n\n3. Three');
		expect(html.match(/<ol/g)).toHaveLength(1);
		expect(html.match(/<li>/g)).toHaveLength(3);
		expect(html).toContain('<pre><code>let a;</code></pre>');
	});

	it('keeps the number of a list that does not start at 1', () => {
		expect(markdownToHtml('4. Four\n5. Five')).toContain('<ol start="4">');
	});

	it('nests lists', () => {
		expect(markdownToHtml('- a\n  - b\n  - c\n- d')).toBe(
			'<ul><li>a<ul><li>b</li><li>c</li></ul></li><li>d</li></ul>',
		);
	});

	it('renders headings down to level 6', () => {
		expect(markdownToHtml('#### Four')).toBe('<h4>Four</h4>');
	});

	it('keeps code block indentation and shows a block that is still streaming', () => {
		expect(markdownToHtml('```\ndef f():\n    return 1')).toBe('<pre><code>def f():\n    return 1</code></pre>');
	});

	it('survives pathological nesting', () => {
		expect(() => markdownToHtml('> '.repeat(5000) + 'x')).not.toThrow();
		expect(() => markdownToHtml('- '.repeat(5000) + 'x')).not.toThrow();
	});
});
