import { renderMarkdown } from './markdown.js';
import { stripPlaceholders } from './sanitize.js';

// ── Config ──────────────────────────────────────────────────────────────────
const EMPTY_TITLE = 'InsertaBot';
const EMPTY_SUBTITLE =
	'Your AI web presence assistant. Ask anything, attach images, or let me handle tasks for you.';
const MAX_RETRIES = 5;
const MAX_RECONNECT_DELAY_MS = 16000;
const STREAM_RENDER_INTERVAL_MS = 80;
const MAX_IMAGE_DIMENSION = 1024;
const MAX_IMAGE_QUALITY = 0.85;
const MAX_PENDING_IMAGES = 4;
const RPC_TIMEOUT_MS = 15000;
const HISTORY_PAGE_SIZE = 30;

// ── Plan + API key resolution ───────────────────────────────────────────────
// Priority: URL param ?plan= / ?key= → <meta> tags → demo defaults.
//
// NOTE: ib_key is sent as a WebSocket URL query parameter but is NOT consumed
// by the Worker (auth is handled via Cloudflare Access JWT). It remains here as
// a placeholder for a future non-Access auth path; remove the connect() plumbing
// too if that path is abandoned.
const IB_PARAMS = (function resolvePlanParams() {
	const params = new URLSearchParams(location.search);
	const planMeta = document.querySelector('meta[name="ib-plan"]');
	const keyMeta = document.querySelector('meta[name="ib-api-key"]');

	const VALID_PLANS = ['demo', 'light', 'plus', 'agent'];
	const plan = (() => {
		const p = params.get('plan') || planMeta?.content || 'agent';
		return VALID_PLANS.includes(p) ? p : 'agent';
	})();
	const apiKey = params.get('key') || keyMeta?.content || null;

	const PLAN_FEATURES = {
		demo: { images: true, mcp: true },
		light: { images: false, mcp: false },
		plus: { images: true, mcp: false },
		agent: { images: true, mcp: true },
	};
	const features = PLAN_FEATURES[plan] || PLAN_FEATURES.demo;

	return { plan, apiKey, features };
})();

// ── DOM refs ─────────────────────────────────────────────────────────────────
const msgList = document.getElementById('messages');
const inputEl = document.getElementById('input');
const sendBtn = document.getElementById('send');
const attachBtn = document.getElementById('attach');
const fileInputEl = document.getElementById('file-input');
const previewStrip = document.getElementById('preview-strip');
const newChatBtn = document.getElementById('new-chat');
const dot = document.getElementById('dot');
const statusTxt = document.getElementById('status-text');
const lightbox = document.getElementById('lightbox');
const lightboxImg = document.getElementById('lightbox-img');
const reconnectBtn = document.createElement('button');

reconnectBtn.className = 'btn-ghost';
reconnectBtn.textContent = 'Reconnect';
reconnectBtn.style.display = 'none';
reconnectBtn.addEventListener('click', () => {
	retryCount = 0;
	reconnectBtn.style.display = 'none';
	connect();
});

// ── Session / state ─────────────────────────────────────────────────────────
// `?c=<id>` opens a specific conversation (a link to one of your own threads);
// otherwise resume the last one this browser had open.
const CONVERSATION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
let instanceId = (() => {
	const fromUrl = new URLSearchParams(location.search).get('c');
	if (fromUrl && CONVERSATION_ID_RE.test(fromUrl)) return fromUrl;
	const stored = localStorage.getItem('ib_instance');
	return stored && CONVERSATION_ID_RE.test(stored) ? stored : crypto.randomUUID();
})();
localStorage.setItem('ib_instance', instanceId);

let messages = [];
let pendingImages = [];
let streaming = null;
let busy = false;
// Id of the turn in flight — what a cancel has to be addressed to.
let activeRequestId = null;
// The turn the reader stopped. Its frames are dropped from here on: chunks
// already in flight when the cancel lands would otherwise keep appending to
// a bubble the reader has already closed.
let cancelledRequestId = null;
let ws = null;
let retryDelay = 1000;
let retryCount = 0;
let addonsOpen = false;
let historyOpen = false;
/** Set once /health reports the Worker has a conversation index. */
let historyAvailable = false;
let historyCursor = null;
let historyItems = [];
const pendingRpc = new Map();
let renderFrame = 0;

// ── Empty state ─────────────────────────────────────────────────────────────
function buildEmptyState() {
	const div = document.createElement('div');
	div.className = 'empty-state';
	div.id = 'empty';
	div.innerHTML = `<h2>${EMPTY_TITLE}</h2><p>${EMPTY_SUBTITLE}</p>`;
	return div;
}

function showEmpty() {
	if (!document.getElementById('empty')) {
		msgList.appendChild(buildEmptyState());
	}
}

function hideEmpty() {
	const el = document.getElementById('empty');
	if (el) el.remove();
}

// ── UI helpers ──────────────────────────────────────────────────────────────
function setConnected(yes) {
	dot.className = 'dot' + (yes ? ' on' : '');
	statusTxt.textContent = yes ? 'Connected' : 'Reconnecting…';
	inputEl.disabled = !yes || busy;
	sendBtn.disabled = !yes;
	attachBtn.disabled = !yes || busy;
	reconnectBtn.style.display = yes || retryCount < MAX_RETRIES ? 'none' : '';
}

function setBusy(yes) {
	busy = yes;
	if (!yes) activeRequestId = null;
	inputEl.disabled = yes;
	attachBtn.disabled = yes;
	// The same button sends and stops, so it stays enabled while a turn runs.
	sendBtn.classList.toggle('stop', yes);
	sendBtn.textContent = yes ? 'Stop' : 'Send';
	sendBtn.setAttribute('aria-label', yes ? 'Stop generating' : 'Send');
}

function scrollBottom() {
	msgList.scrollTop = msgList.scrollHeight;
}

function addRow(role, id) {
	hideEmpty();
	const row = document.createElement('div');
	row.className = `msg-row ${role}`;
	row.dataset.id = id;
	const avatar = document.createElement('div');
	avatar.className = 'avatar';
	avatar.textContent = role === 'user' ? 'You' : 'AI';
	const bubble = document.createElement('div');
	bubble.className = 'bubble';
	row.appendChild(avatar);
	row.appendChild(bubble);
	msgList.appendChild(row);
	scrollBottom();
	return bubble;
}

function extractText(msg) {
	if (Array.isArray(msg.parts)) {
		const txt = msg.parts
			.filter((p) => p.type === 'text')
			.map((p) => p.text)
			.join('');
		if (txt) return txt;
	}
	if (typeof msg.content === 'string') return msg.content;
	return '';
}

/** Text for display: assistant output goes through the placeholder scrub. */
function displayText(msg) {
	const text = extractText(msg);
	return msg.role === 'assistant' ? stripPlaceholders(text) : text;
}

function setBubbleContent(bubbleEl, msg) {
	bubbleEl.innerHTML = '';
	const text = displayText(msg);
	if (text) {
		if (msg.role === 'assistant') {
			bubbleEl.appendChild(renderMarkdown(text));
		} else {
			const span = document.createElement('span');
			span.textContent = text;
			bubbleEl.appendChild(span);
		}
	}
	const fileParts = Array.isArray(msg.parts) ? msg.parts.filter((p) => p.type === 'file') : [];
	for (const fp of fileParts) {
		const img = document.createElement('img');
		img.src = fp.url;
		img.className = 'msg-img';
		img.alt = fp.filename ?? 'image';
		img.addEventListener('click', () => openLightbox(fp.url));
		bubbleEl.appendChild(img);
	}
}

function addToolPill(name) {
	if (!streaming) return;
	const pill = document.createElement('div');
	pill.className = 'tool-pill';
	pill.textContent = name;
	streaming.bubbleEl.appendChild(pill);
	scrollBottom();
}

function renderAll() {
	msgList.innerHTML = '';
	if (messages.length === 0) {
		showEmpty();
		return;
	}
	for (const m of messages) {
		const bubble = addRow(m.role, m.id);
		setBubbleContent(bubble, m);
	}
	scrollBottom();
}

// ── Lightbox ─────────────────────────────────────────────────────────────────
function openLightbox(src) {
	lightboxImg.src = src;
	lightbox.classList.add('open');
}
lightbox.addEventListener('click', () => lightbox.classList.remove('open'));

// ── Add-ons panel ─────────────────────────────────────────────────────────────
function toggleAddons() {
	addonsOpen = !addonsOpen;
	document.getElementById('addons-backdrop').classList.toggle('open', addonsOpen);
	document.getElementById('addons-panel').classList.toggle('open', addonsOpen);
}

function callRpc(method, args) {
	return new Promise((resolve, reject) => {
		if (!ws || ws.readyState !== WebSocket.OPEN) {
			reject(new Error('Not connected'));
			return;
		}
		const id = crypto.randomUUID();
		pendingRpc.set(id, { resolve, reject });
		ws.send(JSON.stringify({ type: 'rpc', id, method, args }));
		setTimeout(() => {
			if (pendingRpc.has(id)) {
				pendingRpc.delete(id);
				reject(new Error('Request timed out'));
			}
		}, RPC_TIMEOUT_MS);
	});
}

function dotClass(state) {
	if (state === 'ready') return 'ready';
	if (state === 'connecting') return 'connecting';
	if (state === 'failed') return 'failed';
	if (state === 'authenticating') return 'authenticating';
	return 'other';
}

function renderAddons(mcp) {
	if (!mcp) return;
	const serversEl = document.getElementById('addons-servers');
	const servers = mcp.servers ?? {};
	const tools = Array.isArray(mcp.tools) ? mcp.tools : [];
	const entries = Object.entries(servers);

	serversEl.innerHTML = '';
	if (entries.length === 0) {
		const empty = document.createElement('p');
		empty.className = 'addons-empty';
		empty.textContent = 'No servers connected yet.';
		serversEl.appendChild(empty);
		return;
	}

	for (const [id, srv] of entries) {
		const serverTools = tools.filter((t) => t.serverId === id);
		const card = document.createElement('div');
		card.className = 'server-card';

		const top = document.createElement('div');
		top.className = 'server-card-top';

		const statusDot = document.createElement('span');
		statusDot.className = `server-status-dot ${dotClass(srv.state)}`;
		statusDot.title = srv.state ?? '';

		const nameEl = document.createElement('span');
		nameEl.className = 'server-name';
		nameEl.title = srv.server_url ?? '';
		nameEl.textContent = srv.name ?? id;

		const disconnectBtn = document.createElement('button');
		disconnectBtn.className = 'server-disconnect';
		disconnectBtn.textContent = 'Remove';
		disconnectBtn.addEventListener('click', async () => {
			disconnectBtn.disabled = true;
			disconnectBtn.textContent = '…';
			try {
				await callRpc('removeServer', [id]);
			} catch {}
			disconnectBtn.disabled = false;
			disconnectBtn.textContent = 'Remove';
		});

		top.appendChild(statusDot);
		top.appendChild(nameEl);
		top.appendChild(disconnectBtn);
		card.appendChild(top);

		if (srv.error) {
			const errEl = document.createElement('div');
			errEl.className = 'server-error';
			errEl.textContent = srv.error;
			card.appendChild(errEl);
		}

		if (srv.state === 'authenticating' && srv.auth_url) {
			const authLink = document.createElement('a');
			authLink.href = srv.auth_url;
			authLink.target = '_blank';
			authLink.rel = 'noopener noreferrer';
			authLink.className = 'addons-auth-link';
			authLink.textContent = 'Authorize to continue →';
			card.appendChild(authLink);
		}

		if (serverTools.length > 0) {
			const toolsEl = document.createElement('div');
			toolsEl.className = 'server-tools';
			for (const t of serverTools) {
				const chip = document.createElement('span');
				chip.className = 'tool-chip';
				chip.title = t.description ?? '';
				chip.textContent = t.name;
				toolsEl.appendChild(chip);
			}
			card.appendChild(toolsEl);
		} else if (srv.state === 'ready') {
			const toolsEl = document.createElement('div');
			toolsEl.className = 'server-tools';
			const chip = document.createElement('span');
			chip.className = 'tool-chip';
			chip.style.opacity = '0.4';
			chip.textContent = 'No tools exposed';
			toolsEl.appendChild(chip);
			card.appendChild(toolsEl);
		}

		serversEl.appendChild(card);
	}
}

async function connectServer() {
	const nameInput = document.getElementById('addons-name');
	const urlInput = document.getElementById('addons-url');
	const tokenInput = document.getElementById('addons-token');
	const errorEl = document.getElementById('addons-form-error');
	const connectBtn = document.getElementById('addons-connect-btn');

	const urlVal = urlInput.value.trim();
	if (!urlVal) {
		errorEl.textContent = 'Please enter a server URL.';
		return;
	}
	let parsedUrl;
	try {
		parsedUrl = new URL(urlVal);
	} catch {
		errorEl.textContent = "That doesn't look like a valid URL.";
		return;
	}
	const nameVal = nameInput.value.trim() || parsedUrl.hostname;
	const tokenVal = tokenInput.value.trim() || undefined;
	errorEl.textContent = '';
	connectBtn.disabled = true;
	connectBtn.textContent = 'Connecting…';
	try {
		await callRpc('addServer', [nameVal, urlVal, tokenVal]);
		nameInput.value = '';
		urlInput.value = '';
		tokenInput.value = '';
	} catch (e) {
		errorEl.textContent = e.message ?? 'Connection failed.';
	} finally {
		connectBtn.disabled = false;
		connectBtn.textContent = 'Connect';
	}
}

// ── Image compression + preview ─────────────────────────────────────────────
function resizeAndCompress(file, maxDim = MAX_IMAGE_DIMENSION, quality = MAX_IMAGE_QUALITY) {
	return new Promise((resolve, reject) => {
		const img = new Image();
		img.onload = () => {
			URL.revokeObjectURL(img.src);
			const { width, height } = img;
			let targetWidth = width;
			let targetHeight = height;
			if (width > maxDim || height > maxDim) {
				const scale = maxDim / Math.max(width, height);
				targetWidth = Math.round(width * scale);
				targetHeight = Math.round(height * scale);
			}
			const canvas = document.createElement('canvas');
			canvas.width = targetWidth;
			canvas.height = targetHeight;
			const ctx = canvas.getContext('2d');
			ctx.drawImage(img, 0, 0, targetWidth, targetHeight);
			const outType = file.type === 'image/png' ? 'image/png' : 'image/jpeg';
			const outQuality = file.type === 'image/png' ? undefined : quality;
			const dataUrl = canvas.toDataURL(outType, outQuality);
			resolve({ dataUrl, mimeType: outType, filename: file.name });
		};
		img.onerror = reject;
		img.src = URL.createObjectURL(file);
	});
}

function updatePreviewStrip() {
	previewStrip.innerHTML = '';
	previewStrip.style.display = pendingImages.length ? 'flex' : 'none';
	pendingImages.forEach((img, i) => {
		const wrap = document.createElement('div');
		wrap.className = 'preview-thumb';
		const imgEl = document.createElement('img');
		imgEl.src = img.dataUrl;
		imgEl.alt = img.filename;
		const rm = document.createElement('button');
		rm.className = 'preview-remove';
		rm.textContent = '×';
		rm.title = 'Remove';
		rm.addEventListener('click', () => {
			pendingImages.splice(i, 1);
			updatePreviewStrip();
		});
		wrap.appendChild(imgEl);
		wrap.appendChild(rm);
		previewStrip.appendChild(wrap);
	});
}

attachBtn.addEventListener('click', () => fileInputEl.click());

fileInputEl.addEventListener('change', async () => {
	const files = Array.from(fileInputEl.files || []);
	for (const file of files) {
		if (pendingImages.length >= MAX_PENDING_IMAGES) break;
		try {
			const compressed = await resizeAndCompress(file);
			pendingImages.push(compressed);
		} catch {}
	}
	fileInputEl.value = '';
	updatePreviewStrip();
});

// ── Streaming helpers (batched for performance) ─────────────────────────────
function startStream(msgId) {
	if (streaming) finalizeStream();
	const bubble = addRow('assistant', msgId);
	const cursor = document.createElement('span');
	cursor.className = 'cursor';
	bubble.appendChild(cursor);
	streaming = { id: msgId, bubbleEl: bubble, text: '', cursor, dirty: false };
}

function scheduleRender() {
	if (!streaming || streaming.dirty) return;
	streaming.dirty = true;
	renderFrame = requestAnimationFrame(() => {
		if (!streaming) return;
		streaming.dirty = false;
		const { bubbleEl, cursor, text } = streaming;
		bubbleEl.innerHTML = '';
		const content = renderMarkdown(stripPlaceholders(text));
		bubbleEl.appendChild(content);
		bubbleEl.appendChild(cursor);
		scrollBottom();
	});
}

function appendChunk(delta) {
	if (!streaming) return;
	streaming.text += delta;
	streaming.dirty = false;
	const now = performance.now();
	const lastRender = streaming.lastRender || 0;
	// Re-render on punctuation/whitespace boundaries or after interval, to balance
	// responsiveness with DOM churn.
	const boundaryChars = /[\s\n\.,;:!?)]$/;
	if (now - lastRender > STREAM_RENDER_INTERVAL_MS || boundaryChars.test(delta)) {
		scheduleRender();
		streaming.lastRender = now;
	}
}

function finalizeStream() {
	if (!streaming) return;
	cancelAnimationFrame(renderFrame);
	const { bubbleEl, cursor, id } = streaming;
	const text = stripPlaceholders(streaming.text);
	if (bubbleEl.contains(cursor)) bubbleEl.removeChild(cursor);
	bubbleEl.innerHTML = '';
	bubbleEl.appendChild(renderMarkdown(text));
	if (!messages.some((m) => m.id === id)) {
		messages.push({
			id,
			role: 'assistant',
			content: text,
			parts: [{ type: 'text', text }],
			createdAt: new Date().toISOString(),
		});
	}
	streaming = null;
	setBusy(false);
}

// ── New conversation ─────────────────────────────────────────────────────────
/**
 * Point the client at conversation `id`. The conversation id names the
 * Durable Object, so this is a reconnect: the old socket is detached first
 * (so its close does not trigger a retry against the old id) and the agent
 * sends the stored transcript once the new one opens.
 */
function openConversation(id) {
	if (streaming) finalizeStream();
	setBusy(false);
	messages = [];
	pendingImages = [];
	updatePreviewStrip();
	instanceId = id;
	localStorage.setItem('ib_instance', instanceId);
	syncUrl();
	renderAll();
	if (ws) {
		const old = ws;
		ws = null;
		old.onclose = null;
		old.onerror = null;
		old.onmessage = null;
		old.close();
	}
	retryCount = 0;
	retryDelay = 1000;
	connect();
	renderHistory();
}

function newConversation() {
	openConversation(crypto.randomUUID());
}

/** Keep `?c=` in step without adding a history entry for every switch. */
function syncUrl() {
	const url = new URL(location.href);
	if (url.searchParams.get('c') === instanceId) return;
	url.searchParams.set('c', instanceId);
	history.replaceState(null, '', url);
}

newChatBtn.addEventListener('click', newConversation);

// ── Conversation history (D1 index, shared with the Android app) ───────────────
async function api(path, init = {}) {
	const res = await fetch(path, {
		...init,
		credentials: 'same-origin',
		headers: { Accept: 'application/json', ...(init.body ? { 'Content-Type': 'application/json' } : {}) },
	});
	if (res.status === 204) return null;
	const body = await res.json().catch(() => ({}));
	if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
	return body;
}

function relativeTime(ms) {
	const min = Math.round((Date.now() - ms) / 60000);
	if (min < 1) return 'just now';
	if (min < 60) return `${min}m ago`;
	const hr = Math.round(min / 60);
	if (hr < 24) return `${hr}h ago`;
	const day = Math.round(hr / 24);
	if (day < 7) return `${day}d ago`;
	return new Date(ms).toLocaleDateString();
}

function historyNotice(text) {
	const list = document.getElementById('history-list');
	list.innerHTML = '';
	const p = document.createElement('p');
	p.className = 'addons-empty';
	p.textContent = text;
	list.appendChild(p);
}

async function loadHistory({ append = false } = {}) {
	if (!historyAvailable) return;
	const params = new URLSearchParams({ limit: String(HISTORY_PAGE_SIZE) });
	if (append && historyCursor) params.set('cursor', historyCursor);
	try {
		const page = await api(`/api/conversations?${params}`);
		historyItems = append ? historyItems.concat(page.conversations) : page.conversations;
		historyCursor = page.nextCursor;
		renderHistory();
	} catch (e) {
		historyNotice(`Couldn't load conversations: ${e.message}`);
	}
}

async function renameConversation(c) {
	const next = prompt('Rename conversation', c.title);
	if (!next || !next.trim() || next.trim() === c.title) return;
	try {
		const updated = await api(`/api/conversations/${encodeURIComponent(c.id)}`, {
			method: 'PATCH',
			body: JSON.stringify({ title: next }),
		});
		Object.assign(c, updated);
		renderHistory();
	} catch (err) {
		alert(`Rename failed: ${err.message}`);
	}
}

async function deleteConversation(c, button) {
	if (!confirm(`Delete “${c.title}”? This removes it on every device and cannot be undone.`)) return;
	button.disabled = true;
	try {
		// Leave the thread first so the open socket is not holding the
		// Durable Object (or re-creating it) while it is deleted.
		if (c.id === instanceId) newConversation();
		await api(`/api/conversations/${encodeURIComponent(c.id)}`, { method: 'DELETE' });
		historyItems = historyItems.filter((x) => x.id !== c.id);
		renderHistory();
	} catch (err) {
		button.disabled = false;
		alert(`Delete failed: ${err.message}`);
	}
}

function historyAction(label, glyph, className, onClick) {
	const btn = document.createElement('button');
	btn.className = className;
	btn.title = label;
	btn.setAttribute('aria-label', label);
	btn.textContent = glyph;
	btn.addEventListener('click', (e) => {
		e.stopPropagation();
		onClick(btn);
	});
	return btn;
}

function renderHistory() {
	const list = document.getElementById('history-list');
	if (!list) return;
	if (historyItems.length === 0) {
		historyNotice('No conversations yet. Send a message to start one.');
		return;
	}
	list.innerHTML = '';
	for (const c of historyItems) {
		const item = document.createElement('div');
		item.className = 'history-item' + (c.id === instanceId ? ' active' : '');
		item.tabIndex = 0;
		item.setAttribute('role', 'button');

		// textContent throughout: titles and previews are user/model text.
		const main = document.createElement('div');
		main.className = 'history-main';
		const title = document.createElement('div');
		title.className = 'history-title';
		title.textContent = c.title;
		const preview = document.createElement('div');
		preview.className = 'history-preview';
		preview.textContent = stripPlaceholders(c.preview);
		const meta = document.createElement('div');
		meta.className = 'history-meta';
		meta.textContent = `${relativeTime(c.updatedAt)} · ${c.messageCount} msg${c.messageCount === 1 ? '' : 's'}`;
		main.append(title, preview, meta);

		const choose = () => {
			if (c.id !== instanceId) openConversation(c.id);
			toggleHistory(false);
		};
		item.addEventListener('click', choose);
		item.addEventListener('keydown', (e) => {
			if (e.target === item && (e.key === 'Enter' || e.key === ' ')) {
				e.preventDefault();
				choose();
			}
		});

		item.append(
			main,
			historyAction(`Rename ${c.title}`, '✎', 'history-action', () => renameConversation(c)),
			historyAction(`Delete ${c.title}`, '✕', 'history-action danger', (btn) => deleteConversation(c, btn)),
		);
		list.appendChild(item);
	}
	if (historyCursor) {
		const more = document.createElement('button');
		more.className = 'btn-ghost history-more';
		more.textContent = 'Load more';
		more.addEventListener('click', () => loadHistory({ append: true }));
		list.appendChild(more);
	}
	// "Delete all my data": every thread, its messages, memories and add-ons.
	const wipe = document.createElement('button');
	wipe.className = 'btn-ghost history-more history-wipe';
	wipe.textContent = 'Delete all conversations';
	wipe.addEventListener('click', () => deleteAllConversations(wipe));
	list.appendChild(wipe);
}

async function deleteAllConversations(button) {
	const ok = confirm(
		'Delete ALL your conversations?\n\nEvery conversation, its messages and its add-ons will be deleted on every device. This cannot be undone.',
	);
	if (!ok) return;
	button.disabled = true;
	button.textContent = 'Deleting…';
	// Off the current thread first, so the open socket does not hold (or
	// re-create) a Durable Object that is being destroyed.
	newConversation();

	let totalDeleted = 0;
	let remaining = null;
	let failure = null;
	try {
		// The Worker deletes in batches and reports what is left.
		for (let i = 0; i < 100; i++) {
			const result = await deleteAllBatch();
			totalDeleted += result?.deleted ?? 0;
			remaining = result?.remaining ?? 0;
			if (!remaining) break;
			// Nothing deleted but rows remain: stop rather than spin.
			if (!result?.deleted) {
				failure = new Error('the server stopped making progress');
				break;
			}
			button.textContent = `Deleting… (${remaining} left)`;
		}
		if (!failure && remaining) failure = new Error('gave up after too many batches');
	} catch (err) {
		failure = err;
	}

	if (!failure) {
		historyItems = [];
		historyCursor = null;
		renderHistory();
		return;
	}

	// Partial or failed run: some threads may already be gone, so resync the
	// list from the server instead of trusting the stale local copy.
	button.disabled = false;
	button.textContent = 'Delete all conversations';
	const done = totalDeleted ? ` ${totalDeleted} conversation(s) were deleted before it stopped.` : '';
	alert(`Delete failed: ${failure.message}.${done} You can try again to remove the rest.`);
	loadHistory();
}

// One batch, retried on transient errors (network blips, 5xx) with backoff.
async function deleteAllBatch(attempts = 3) {
	for (let attempt = 1; ; attempt++) {
		try {
			return await api('/api/conversations?confirm=all', { method: 'DELETE' });
		} catch (err) {
			if (attempt >= attempts) throw err;
			await new Promise((r) => setTimeout(r, 500 * 2 ** (attempt - 1)));
		}
	}
}

function toggleHistory(force) {
	historyOpen = typeof force === 'boolean' ? force : !historyOpen;
	document.getElementById('history-backdrop').classList.toggle('open', historyOpen);
	document.getElementById('history-panel').classList.toggle('open', historyOpen);
	// Refresh on open: the list may have changed on another device.
	if (historyOpen) loadHistory();
}

/** Show the Chats button only when the Worker has an index to list. */
async function detectHistory() {
	try {
		const res = await fetch('/health', { credentials: 'same-origin' });
		const health = await res.json();
		historyAvailable = !!health?.features?.conversations;
		// Say where add-ons live only when they really follow the account.
		document.getElementById('addons-scope').hidden = !health?.features?.accountTools;
	} catch {
		historyAvailable = false;
	}
	document.getElementById('history-btn').hidden = !historyAvailable;
}

// ── WebSocket (with capped retries) ───────────────────────────────────────────
function connect() {
	if (retryCount >= MAX_RETRIES) {
		setConnected(false);
		statusTxt.textContent = 'Disconnected';
		reconnectBtn.style.display = '';
		console.warn(`[WS] Reached max retries (${MAX_RETRIES}); waiting for user to reconnect`);
		return;
	}

	const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
	const keyParam = IB_PARAMS.apiKey ? `?ib_key=${encodeURIComponent(IB_PARAMS.apiKey)}` : '';
	const socket = new WebSocket(
		`${proto}//${location.host}/agents/chat-agent/${encodeURIComponent(instanceId)}${keyParam}`,
	);
	ws = socket;

	ws.onopen = () => {
		retryCount = 0;
		retryDelay = 1000;
		setConnected(true);
	};

	ws.onclose = () => {
		// A socket replaced by openConversation() must not schedule a retry.
		if (ws !== socket) return;
		setConnected(false);
		finalizeStream();
		setBusy(false);
		ws = null;
		retryCount++;
		if (retryCount >= MAX_RETRIES) {
			statusTxt.textContent = 'Disconnected';
			reconnectBtn.style.display = '';
			return;
		}
		setTimeout(connect, retryDelay);
		retryDelay = Math.min(retryDelay * 2, MAX_RECONNECT_DELAY_MS);
	};

	ws.onerror = () => socket.close();

	ws.onmessage = (evt) => {
		let data;
		try {
			data = JSON.parse(evt.data);
		} catch {
			return;
		}
		onAgentMessage(data);
	};
}

function onAgentMessage(data) {
	switch (data.type) {
		case 'rpc': {
			const p = pendingRpc.get(data.id);
			if (p) {
				pendingRpc.delete(data.id);
				if (data.success) p.resolve(data.result);
				else p.reject(new Error(data.error ?? 'RPC error'));
			}
			break;
		}

		case 'cf_agent_mcp_servers':
			renderAddons(data.mcp);
			break;

		case 'cf_agent_chat_messages':
			if (Array.isArray(data.messages) && !streaming) {
				messages = data.messages;
				renderAll();
			}
			break;

		case 'cf_agent_use_chat_response': {
			const { body, done, id: reqId } = data;
			if (reqId && reqId === cancelledRequestId) break;

			if (body) {
				let chunk;
				try {
					chunk = JSON.parse(body);
				} catch {
					break;
				}

				switch (chunk.type) {
					case 'start':
						startStream(chunk.messageId ?? reqId);
						break;
					case 'text-delta':
						if (!streaming) startStream(reqId);
						appendChunk(chunk.delta ?? chunk.textDelta ?? '');
						break;
					case 'tool-input-start':
					case 'tool-input-available':
					case 'tool-call':
						addToolPill(chunk.toolName ?? chunk.name ?? 'tool');
						break;
					case 'tool-output-available':
					case 'tool-result':
						if (!streaming) startStream(reqId);
						break;
					case 'tool-output-error':
					case 'tool-error': {
						const toolName = chunk.toolName ?? chunk.name ?? 'tool';
						const errText = chunk.errorText ?? chunk.error ?? 'tool execution failed';
						if (!streaming) startStream(reqId);
						streaming.text += `\n\n*[Tool \`${toolName}\` failed: ${errText}]*`;
						finalizeStream();
						break;
					}
						case 'finish':
							finalizeStream();
							// A new thread now has a title; an old one moved to the top.
							if (historyOpen) loadHistory();
							break;
					case 'error':
						if (!streaming) startStream(reqId);
						streaming.text += `\n\n*[Error: ${chunk.errorText ?? chunk.error ?? 'unknown'}]*`;
						finalizeStream();
						break;
				}
			}

			if (done) finalizeStream();
			break;
		}

		case 'cf_agent_state':
			if (data.state?.messages && !streaming) {
				messages = data.state.messages;
				renderAll();
			}
			break;
	}
}

// ── Sending ───────────────────────────────────────────────────────────────────
function send() {
	const text = inputEl.value.trim();
	if ((!text && !pendingImages.length) || busy || !ws || ws.readyState !== WebSocket.OPEN) return;

	const parts = [];
	if (text) parts.push({ type: 'text', text });
	for (const img of pendingImages) {
		parts.push({ type: 'file', mediaType: img.mimeType, url: img.dataUrl, filename: img.filename });
	}

	const userMsg = {
		id: crypto.randomUUID(),
		role: 'user',
		content: text || ' ',
		parts,
		createdAt: new Date().toISOString(),
	};
	messages.push(userMsg);

	const bubble = addRow('user', userMsg.id);
	setBubbleContent(bubble, userMsg);
	scrollBottom();

	pendingImages = [];
	updatePreviewStrip();
	inputEl.value = '';
	inputEl.style.height = 'auto';
	setBusy(true);
	activeRequestId = crypto.randomUUID();
	cancelledRequestId = null;

	ws.send(
		JSON.stringify({
			type: 'cf_agent_use_chat_request',
			id: activeRequestId,
			init: {
				method: 'POST',
				body: JSON.stringify({ messages, trigger: 'submit-message' }),
			},
		}),
	);
}

// ── Stopping ─────────────────────────────────────────────────────────────────
/**
 * Aborts the turn in flight. The agent breaks out of its send loop *without*
 * broadcasting a terminal `done` frame, so this ends the local streaming state
 * itself — waiting for a finish that never comes would leave the UI busy.
 * Mirrors ChatViewModel.stop() in insertabot-android.
 */
function stop() {
	const requestId = activeRequestId;
	if (!requestId) return;
	cancelledRequestId = requestId;
	if (ws && ws.readyState === WebSocket.OPEN) {
		ws.send(JSON.stringify({ type: 'cf_agent_chat_request_cancel', id: requestId }));
	}
	if (streaming) {
		streaming.text += '\n\n_[Stopped]_';
		finalizeStream();
	} else {
		// Stopped before the first token: an empty bubble is worse than none.
		setBusy(false);
	}
}

// ── Input events ───────────────────────────────────────────────────────────
inputEl.addEventListener('input', () => {
	inputEl.style.height = 'auto';
	inputEl.style.height = Math.min(inputEl.scrollHeight, 160) + 'px';
});

inputEl.addEventListener('keydown', (e) => {
	if (e.key === 'Enter' && !e.shiftKey) {
		e.preventDefault();
		send();
	}
});

sendBtn.addEventListener('click', () => (busy ? stop() : send()));

// ── Boot ─────────────────────────────────────────────────────────────────────
(function applyPlanUI() {
	const badge = document.getElementById('plan-badge');
	const banner = document.getElementById('demo-banner');
	const labels = {
		demo: 'Demo',
		light: 'Light',
		plus: 'Plus ✦',
		agent: 'Agent ✦✦',
	};
	if (badge) {
		badge.textContent = labels[IB_PARAMS.plan] || 'Demo';
		badge.className = `plan-badge ${IB_PARAMS.plan}`;
	}
	if (IB_PARAMS.plan === 'demo' && banner) {
		banner.classList.add('visible');
	}
	if (attachBtn) {
		attachBtn.style.display = IB_PARAMS.features.images ? '' : 'none';
	}
	const addonsBtn = document.getElementById('addons-btn');
	if (addonsBtn && !IB_PARAMS.features.mcp) {
		addonsBtn.style.display = 'none';
	}
	// Insert reconnect button into the status area for agent/demo plans
	const status = document.querySelector('.status');
	if (status) status.appendChild(reconnectBtn);
})();

document.getElementById('history-btn').addEventListener('click', () => toggleHistory());
document.getElementById('history-close').addEventListener('click', () => toggleHistory(false));
document.getElementById('history-backdrop').addEventListener('click', () => toggleHistory(false));
document.getElementById('history-new').addEventListener('click', () => {
	newConversation();
	toggleHistory(false);
});
document.addEventListener('keydown', (e) => {
	if (e.key === 'Escape' && historyOpen) toggleHistory(false);
});

document.getElementById('addons-btn').addEventListener('click', toggleAddons);
document.getElementById('addons-close').addEventListener('click', toggleAddons);
document.getElementById('addons-backdrop').addEventListener('click', toggleAddons);
document.getElementById('addons-connect-btn').addEventListener('click', connectServer);
document.getElementById('addons-url').addEventListener('keydown', (e) => {
	if (e.key === 'Enter') connectServer();
});

showEmpty();
syncUrl();
connect();
detectHistory();
