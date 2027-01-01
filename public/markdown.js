// ── Inline markdown renderer (no external deps, line-by-line) ───────────────
//
// Extracted from index.js so the escaping and URL-sanitising logic can be unit
// tested without a DOM. Rendered output is assigned via `innerHTML`, so every
// function here is a security boundary — see escHtml/safeUrl below.

/**
 * Escape text for interpolation into HTML.
 *
 * Quotes are escaped as well as `&<>`, which matters because parseInline
 * interpolates a captured link target into an `href="…"` attribute. Escaping
 * only `&<>` (as an earlier version did) left `"` live, so a link target could
 * close the attribute and inject event handlers:
 *   [y](https://a.com" autofocus onfocus="alert(1))
 * That is defence in depth alongside safeUrl(): attribute breakout is closed
 * here, dangerous schemes are closed there.
 */
export function escHtml(s) {
	return String(s)
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&#39;');
}

/** Schemes permitted in rendered link targets. */
const SAFE_SCHEME_RE = /^(?:https?|mailto|tel):/i;

/**
 * Characters browsers strip or ignore while parsing a URL. They must be removed
 * *before* the scheme test, or `java\tscript:alert(1)` slips past an allowlist
 * that only ever sees the literal string.
 */
const URL_IGNORED_CHARS_RE = /[\u0000-\u0020\u007f-\u00a0]/g;

/** Minimal entity decode, since escHtml has already run by the time we get here. */
function decodeBasicEntities(s) {
	return s
		.replace(/&#x27;/gi, "'")
		.replace(/&#39;/g, "'")
		.replace(/&quot;/gi, '"')
		.replace(/&lt;/gi, '<')
		.replace(/&gt;/gi, '>')
		.replace(/&amp;/gi, '&');
}

/**
 * Characters that never legitimately appear unencoded in a link destination.
 * Their presence means the target is an injection attempt, not a URL: per
 * CommonMark a destination containing spaces must be `<…>`-wrapped or
 * percent-encoded, and quotes/angle brackets are the raw material of an
 * attribute breakout. Rejecting outright beats relying on escaping alone —
 * the payload never reaches the attribute in any form.
 */
const URL_FORBIDDEN_RE = /["'<>`\s\\]/;

/**
 * Return `url` if it is safe to use as a link target, otherwise '#'.
 *
 * Blocks `javascript:`, `data:`, `vbscript:` and friends. Protocol-relative
 * (`//host`) and same-document/relative targets are allowed; anything with an
 * explicit scheme must be in the allowlist. Model output is untrusted input
 * here — tool results from a connected MCP server flow straight into it.
 */
export function safeUrl(url) {
	// Decode first: the caller has already run escHtml over the whole string, and
	// a scheme test against `&quot;` or `java&#9;script:` would be meaningless.
	const decoded = decodeBasicEntities(String(url));

	if (URL_FORBIDDEN_RE.test(decoded)) return '#';

	const probe = decoded.replace(URL_IGNORED_CHARS_RE, '').trim();

	if (probe === '') return '#';

	// Relative, root-relative, protocol-relative, query or fragment targets have
	// no scheme of their own and inherit the page's.
	if (/^(?:[/?#]|\.{1,2}\/)/.test(probe)) return url;

	// A colon before the first path/query/fragment delimiter means an explicit
	// scheme, which must be allowlisted. `foo:bar` and `javascript:…` both land
	// here; `example.com/a:b` does not.
	const delimiter = probe.search(/[/?#]/);
	const head = delimiter === -1 ? probe : probe.slice(0, delimiter);
	if (head.includes(':')) return SAFE_SCHEME_RE.test(probe) ? url : '#';

	// Bare hostname such as `example.com/path`.
	return url;
}

/** Trailing punctuation that belongs to the sentence, not to a bare URL. */
const URL_TRAILING_RE = /(?:[.,;:!?)\]]|&#39;|&quot;|&gt;|\*|_)+$/;

function link(href, label) {
	// A NUL is one of parseInline's placeholders; never expand one in an attribute.
	const target = href.includes('\u0000') ? '#' : safeUrl(href);
	return `<a href="${target}" target="_blank" rel="noopener noreferrer">${label}</a>`;
}

/**
 * Inline markup: code, links, emphasis.
 *
 * Code spans and links are lifted out before emphasis runs and put back after
 * it. Otherwise the emphasis rules rewrite their contents: `__init__` in
 * backticks lost its underscores, and so did URLs containing them. The
 * placeholder uses NUL, which is stripped from the input first so that text
 * cannot forge one.
 */
export function parseInline(s) {
	const held = [];
	const hold = (html) => `\u0000${held.push(html) - 1}\u0000`;

	const out = escHtml(String(s).replace(/\u0000/g, ''))
		.replace(/(`+)(?!`)([\s\S]*?[^`])\1(?!`)/g, (_m, _ticks, code) => {
			// CommonMark: one space of padding lets a span start or end with a backtick.
			const inner = /^ .*[^ ].* $/.test(code) ? code.slice(1, -1) : code;
			return hold(`<code>${inner}</code>`);
		})
		// `href` arrives already escaped by the escHtml() call at the top of this
		// chain, so it holds no raw quote and cannot break out of the attribute.
		// Re-escaping here would double-encode it (`&quot;` → `&amp;quot;`) and
		// corrupt legitimate URLs containing `&`.
		.replace(
			/\[([^\]]+)\]\(((?:[^()]|\([^()]*\))+)\)/g,
			(_m, text, href) => hold(link(href, emphasis(text))),
		)
		.replace(/(^|[\s(>])(https?:\/\/[^\s<\u0000]+)/gi, (_m, before, raw) => {
			let url = raw;
			let after = '';
			const trailing = url.match(URL_TRAILING_RE);
			if (trailing) {
				// Keep a closing bracket that the URL itself opened.
				const keep = trailing[0].startsWith(')') && url.includes('(') ? 1 : 0;
				after = trailing[0].slice(keep);
				url = url.slice(0, url.length - after.length);
			}
			return before + hold(link(url, url)) + after;
		});

	let html = emphasis(out);
	// A held link may itself contain a held code span, so restore until none are left.
	while (html.includes('\u0000')) html = html.replace(/\u0000(\d+)\u0000/g, (_m, n) => held[n]);
	return html;
}

function emphasis(s) {
	return s
		.replace(/\*\*\*(.+?)\*\*\*/g, '<strong><em>$1</em></strong>')
		.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
		.replace(/__(.+?)__/g, '<strong>$1</strong>')
		.replace(/\*([^*\n]+)\*/g, '<em>$1</em>')
		// Underscore emphasis only at word boundaries, matching CommonMark.
		// Without the guards, identifiers like MY_CONST_NAME render as italics
		// and look like garbled foreign text.
		.replace(/(^|[\s(["'])_([^_\n]+)_(?=$|[\s)\]"'.,;:!?])/g, '$1<em>$2</em>')
		.replace(/~~(.+?)~~/g, '<del>$1</del>');
}

// ── Blocks ──────────────────────────────────────────────────────────────────

const FENCE_RE = /^(\s*)(`{3,}|~{3,})/;
const HEADING_RE = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const RULE_RE = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/;
const QUOTE_RE = /^\s{0,3}>\s?/;
const ITEM_RE = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
/** The `|---|:---:|` line that turns the line above it into a table header. */
const TABLE_DIVIDER_RE = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;

/** Model output is untrusted, so nesting is bounded rather than left to the stack. */
const MAX_DEPTH = 12;

const indentOf = (line) => line.replace(/\t/g, '    ').match(/^ */)[0].length;

function dedent(line, by) {
	const expanded = line.replace(/^\t+/, (tabs) => '    '.repeat(tabs.length));
	return expanded.slice(Math.min(by, expanded.match(/^ */)[0].length));
}

/** Split a table row on `|`, leaving `\|` and pipes inside code spans alone. */
function tableCells(line) {
	const cells = [''];
	let inCode = false;
	const row = line.trim().replace(/^\|/, '');
	for (let i = 0; i < row.length; i++) {
		if (row[i] === '\\' && row[i + 1] === '|') {
			cells[cells.length - 1] += '|';
			i++;
		} else if (row[i] === '|' && !inCode) {
			cells.push('');
		} else {
			if (row[i] === '`') inCode = !inCode;
			cells[cells.length - 1] += row[i];
		}
	}
	if (cells.length > 1 && !cells.at(-1).trim()) cells.pop();
	return cells.map((c) => c.trim());
}

function isTableStart(lines, i) {
	const next = lines[i + 1];
	return (
		lines[i].includes('|') &&
		next !== undefined &&
		next.includes('-') &&
		TABLE_DIVIDER_RE.test(next) &&
		tableCells(lines[i]).length === tableCells(next).length
	);
}

function startsBlock(lines, i) {
	const line = lines[i];
	return (
		FENCE_RE.test(line) ||
		HEADING_RE.test(line) ||
		RULE_RE.test(line) ||
		QUOTE_RE.test(line) ||
		ITEM_RE.test(line) ||
		isTableStart(lines, i)
	);
}

/** Render one list starting at `lines[i]`. Returns its HTML and the next line index. */
function renderList(lines, i, depth) {
	const first = lines[i].match(ITEM_RE);
	const ordered = /\d/.test(first[2]);
	const base = indentOf(lines[i]);
	const items = [];

	while (i < lines.length) {
		const m = lines[i].match(ITEM_RE);
		if (!m || RULE_RE.test(lines[i]) || indentOf(lines[i]) > base + 1 || indentOf(lines[i]) < base) break;
		if (/\d/.test(m[2]) !== ordered) break;

		const body = [m[3]];
		const textColumn = base + m[2].length + 1;
		i++;
		while (i < lines.length) {
			const line = lines[i];
			if (line.trim() === '') {
				// A blank line ends the list unless what follows is indented under
				// this item or is the next item. This is what keeps a numbered list
				// with blank lines between its steps from restarting at 1.
				let j = i;
				while (j < lines.length && lines[j].trim() === '') j++;
				if (j < lines.length && indentOf(lines[j]) > base + 1) {
					body.push('');
					i = j;
					continue;
				}
				break;
			}
			const indent = indentOf(line);
			if (indent > base + 1) {
				body.push(dedent(line, textColumn));
			} else if (startsBlock(lines, i) || body.at(-1) === '') {
				break;
			} else {
				body.push(line.trim());
			}
			i++;
		}
		items.push(body);

		// Step over blank lines only when the same list carries on after them.
		let j = i;
		while (j < lines.length && lines[j].trim() === '') j++;
		const next = j > i && j < lines.length ? lines[j].match(ITEM_RE) : null;
		if (next && /\d/.test(next[2]) === ordered && Math.abs(indentOf(lines[j]) - base) <= 1) i = j;
	}

	const start = ordered ? parseInt(first[2], 10) : 1;
	const tag = ordered ? 'ol' : 'ul';
	const attr = ordered && start !== 1 ? ` start="${start}"` : '';
	const html = items.map((body) => {
		// The common case, one line of text, needs no paragraph inside the item.
		const inner = blocksToHtml(body, depth + 1).replace(/^<p>([\s\S]*?)<\/p>/, '$1');
		return `<li>${inner}</li>`;
	});
	return { html: `<${tag}${attr}>${html.join('')}</${tag}>`, next: i };
}

function blocksToHtml(lines, depth = 0) {
	if (depth > MAX_DEPTH) return `<p>${parseInline(lines.join(' '))}</p>`;
	let html = '';
	let para = [];
	const flush = () => {
		if (para.length) html += `<p>${parseInline(para.join(' '))}</p>`;
		para = [];
	};

	let i = 0;
	while (i < lines.length) {
		const line = lines[i];

		const fence = line.match(FENCE_RE);
		if (fence) {
			flush();
			const indent = indentOf(line);
			const closing = new RegExp(`^\\s*\\${fence[2][0]}{${fence[2].length},}\\s*$`);
			const code = [];
			i++;
			// No closing fence yet means the block is still streaming in.
			while (i < lines.length && !closing.test(lines[i])) code.push(dedent(lines[i++], indent));
			i++;
			// Escaped and never passed to parseInline: code blocks are never markup.
			html += `<pre><code>${escHtml(code.join('\n'))}</code></pre>`;
			continue;
		}

		const heading = line.match(HEADING_RE);
		if (heading) {
			flush();
			const level = heading[1].length;
			html += `<h${level}>${parseInline(heading[2])}</h${level}>`;
			i++;
			continue;
		}

		if (RULE_RE.test(line)) {
			flush();
			html += '<hr>';
			i++;
			continue;
		}

		if (QUOTE_RE.test(line)) {
			flush();
			const quoted = [];
			while (i < lines.length && QUOTE_RE.test(lines[i])) quoted.push(lines[i++].replace(QUOTE_RE, ''));
			html += `<blockquote>${blocksToHtml(quoted, depth + 1)}</blockquote>`;
			continue;
		}

		if (isTableStart(lines, i)) {
			flush();
			const head = tableCells(line);
			i += 2;
			let rows = '';
			while (i < lines.length && lines[i].includes('|') && lines[i].trim() !== '') {
				const cells = tableCells(lines[i++]);
				rows += `<tr>${head.map((_h, n) => `<td>${parseInline(cells[n] ?? '')}</td>`).join('')}</tr>`;
			}
			html +=
				`<div class="table-scroll"><table><thead><tr>${head.map((h) => `<th>${parseInline(h)}</th>`).join('')}</tr></thead>` +
				`<tbody>${rows}</tbody></table></div>`;
			continue;
		}

		if (ITEM_RE.test(line)) {
			flush();
			const list = renderList(lines, i, depth);
			html += list.html;
			i = list.next;
			continue;
		}

		if (line.trim() === '') flush();
		else para.push(line.trim());
		i++;
	}

	flush();
	return html;
}

/** Markdown → HTML string. Pure, so it can be tested without a DOM. */
export function markdownToHtml(text) {
	return blocksToHtml(String(text).replace(/\r\n?/g, '\n').split('\n'));
}

export function renderMarkdown(text) {
	const div = document.createElement('div');
	div.className = 'bubble-content';
	div.innerHTML = markdownToHtml(text);
	return div;
}
