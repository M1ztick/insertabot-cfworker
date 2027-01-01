import { renderMarkdown } from './markdown.js';
import { stripPlaceholders } from './sanitize.js';
import { applyChunk, createTurn, partsOfMessage, readFrame, textPartsOf } from './turn.js';

// ── Config ──────────────────────────────────────────────────────────────────
const EMPTY_TITLE = 'InsertaBot';
const EMPTY_SUBTITLE =
	'Your AI web presence assistant. Ask anything, attach images, or let me handle tasks for you.';
/** Failed attempts before the header offers a manual Reconnect. Retries go on regardless. */
const RETRIES_BEFORE_BUTTON = 5;
const MAX_RECONNECT_DELAY_MS = 16000;
const STREAM_RENDER_INTERVAL_MS = 80;
const MAX_IMAGE_DIMENSION = 1024;
const MAX_IMAGE_QUALITY = 0.85;
const MAX_PENDING_IMAGES = 4;
const RPC_TIMEOUT_MS = 15000;
const HISTORY_PAGE_SIZE = 30;
/** The agent updates the conversation index just after a turn ends. */
const INDEX_SETTLE_MS = 600;
/** How close to the end counts as "following" a reply as it streams in. */
const FOLLOW_THRESHOLD_PX = 80;
/** How long an idle socket may take to answer before it is treated as dead. */
const PROBE_TIMEOUT_MS = 5000;
const DRAFT_KEY = 'ib_draft';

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
const hintEl = document.getElementById('composer-hint');
const reconnectBtn = document.createElement('button');

reconnectBtn.className = 'btn-ghost';
reconnectBtn.textContent = 'Reconnect';
reconnectBtn.style.display = 'none';
reconnectBtn.addEventListener('click', () => {
	if (signedOut) {
		// Cloudflare Access shows its sign-in page on a full page load.
		sessionStorage.setItem(DRAFT_KEY, inputEl.value);
		location.reload();
		return;
	}
	reconnectNow();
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
let retryTimer = 0;
let probeTimer = 0;
/** Cloudflare Access turned us away: reconnecting cannot work until they sign in. */
let signedOut = false;
/** False while the reader has scrolled up, so new text does not drag them back down. */
let following = true;
let hintTimer = 0;
let loadingTimer = 0;
let addonsOpen = false;
let historyOpen = false;
/** Set once /health reports the Worker has a conversation index. */
let historyAvailable = false;
let historyCursor = null;
let historyItems = [];
const pendingRpc = new Map();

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
	if (yes) {
		signedOut = false;
		statusTxt.textContent = 'Connected';
	} else if (signedOut) {
		statusTxt.textContent = 'Signed out';
	} else {
		statusTxt.textContent = retryCount < RETRIES_BEFORE_BUTTON ? 'Reconnecting…' : 'Offline';
	}
	reconnectBtn.textContent = signedOut ? 'Sign in' : 'Reconnect';
	reconnectBtn.style.display = yes || (!signedOut && retryCount < RETRIES_BEFORE_BUTTON) ? 'none' : '';
	// The text box stays usable throughout: disabling it dropped the cursor
	// mid-sentence on every network blip. send() holds the message instead.
	sendBtn.disabled = !yes;
	attachBtn.disabled = !yes;
}

function setBusy(yes) {
	busy = yes;
	if (!yes) activeRequestId = null;
	// The same button sends and stops, so it stays enabled while a turn runs.
	// The text box does too, so the next message can be written meanwhile.
	sendBtn.classList.toggle('stop', yes);
	sendBtn.textContent = yes ? 'Stop' : 'Send';
	sendBtn.setAttribute('aria-label', yes ? 'Stop generating' : 'Send');
}

/** A short note above the text box that clears itself. */
function showHint(text) {
	hintEl.textContent = text;
	hintEl.hidden = false;
	clearTimeout(hintTimer);
	hintTimer = setTimeout(clearHint, 6000);
}

function clearHint() {
	clearTimeout(hintTimer);
	hintEl.hidden = true;
	hintEl.textContent = '';
}

function scrollBottom({ force = false } = {}) {
	if (force) following = true;
	if (following) msgList.scrollTop = msgList.scrollHeight;
}

msgList.addEventListener(
	'scroll',
	() => {
		following = msgList.scrollHeight - msgList.scrollTop - msgList.clientHeight < FOLLOW_THRESHOLD_PX;
	},
	{ passive: true },
);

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

/** Draw text and tool calls in the order they happened. */
function renderParts(bubbleEl, parts) {
	let pills = null;
	for (const part of parts) {
		if (part.type === 'text') {
			const text = stripPlaceholders(part.text);
			if (!text.trim()) continue;
			pills = null;
			bubbleEl.appendChild(renderMarkdown(text));
			continue;
		}
		if (!pills) {
			pills = document.createElement('div');
			pills.className = 'tool-pills';
			bubbleEl.appendChild(pills);
		}
		// A long task can call one tool dozens of times: count repeats on one pill.
		const prev = pills.lastElementChild;
		if (prev && prev.dataset.name === part.name && prev.dataset.state === part.state && !part.error) {
			prev.dataset.count = String(Number(prev.dataset.count) + 1);
			prev.textContent = `${part.name} ×${prev.dataset.count}`;
			continue;
		}
		const pill = document.createElement('div');
		pill.className = `tool-pill ${part.state}`;
		pill.dataset.name = part.name;
		pill.dataset.state = part.state;
		pill.dataset.count = '1';
		pill.textContent = part.state === 'failed' ? `${part.name} failed` : part.name;
		if (part.error) pill.title = part.error;
		pills.appendChild(pill);
	}
}

function setBubbleContent(bubbleEl, msg) {
	bubbleEl.innerHTML = '';
	if (msg.role === 'assistant') {
		renderParts(bubbleEl, partsOfMessage(msg));
	} else {
		const text = partsOfMessage(msg)
			.filter((p) => p.type === 'text')
			.map((p) => p.text)
			.join('');
		if (text.trim()) {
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

/**
 * A line about the chat rather than part of it: an error, or "Stopped".
 * Never added to `messages`. Those are sent back with every turn, so an error
 * written into a reply was stored, and read by the model as its own words.
 */
function addNotice(text, kind = '') {
	hideEmpty();
	const el = document.createElement('div');
	el.className = `chat-notice ${kind}`.trim();
	el.setAttribute('role', kind === 'error' ? 'alert' : 'status');
	el.textContent = text;
	msgList.appendChild(el);
	scrollBottom();
}

function renderAll() {
	clearTimeout(loadingTimer);
	msgList.innerHTML = '';
	for (const m of messages) {
		const bubble = addRow(m.role, m.id);
		setBubbleContent(bubble, m);
		// A turn stopped before it said anything is stored with no content.
		if (!bubble.childNodes.length) bubble.parentElement.remove();
	}
	if (!msgList.childNodes.length) showEmpty();
	scrollBottom({ force: true });
}

// ── Lightbox ─────────────────────────────────────────────────────────────────
function openLightbox(src) {
	lightboxImg.src = src;
	lightbox.classList.add('open');
}
lightbox.addEventListener('click', () => lightbox.classList.remove('open'));

// ── Add-ons panel ─────────────────────────────────────────────────────────────
function toggleAddons(force) {
	addonsOpen = typeof force === 'boolean' ? force : !addonsOpen;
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
		if (pendingImages.length >= MAX_PENDING_IMAGES) {
			showHint(`You can attach up to ${MAX_PENDING_IMAGES} images per message.`);
			break;
		}
		try {
			const compressed = await resizeAndCompress(file);
			pendingImages.push(compressed);
		} catch {
			showHint(`This browser can't read “${file.name}” as an image. Try a PNG or JPEG.`);
		}
	}
	fileInputEl.value = '';
	updatePreviewStrip();
});

// ── Streaming helpers (batched for performance) ─────────────────────────────
function startStream(msgId) {
	if (streaming) finalizeStream();
	// After a reconnect the agent replays the turn from its start, so a partial
	// copy already on the page is replaced rather than repeated.
	if (msgId) {
		messages = messages.filter((m) => m.id !== msgId);
		for (const row of msgList.querySelectorAll('.msg-row.assistant')) {
			if (row.dataset.id === msgId) row.remove();
		}
	}
	const bubble = addRow('assistant', msgId);
	const cursor = document.createElement('span');
	cursor.className = 'cursor';
	bubble.appendChild(cursor);
	streaming = { id: msgId, bubbleEl: bubble, turn: createTurn(), cursor, timer: 0 };
}

function drawStream() {
	if (!streaming) return;
	clearTimeout(streaming.timer);
	streaming.timer = 0;
	const { bubbleEl, cursor, turn } = streaming;
	bubbleEl.innerHTML = '';
	renderParts(bubbleEl, turn.parts);
	bubbleEl.appendChild(cursor);
	scrollBottom();
}

/** One redraw per interval, however many chunks arrive in it. */
function scheduleRender() {
	if (!streaming || streaming.timer) return;
	streaming.timer = setTimeout(drawStream, STREAM_RENDER_INTERVAL_MS);
}

/**
 * Settle the bubble being streamed. Does not end the turn: see endTurn().
 *
 * `keep: false` leaves the text on the page but out of `messages`. Used when the
 * connection drops: `messages` goes back with the next turn, and half a reply
 * would overwrite the full one the agent went on to store.
 */
function finalizeStream({ keep = true } = {}) {
	if (!streaming) return;
	drawStream();
	const { bubbleEl, cursor, id, turn } = streaming;
	cursor.remove();
	streaming = null;
	if (!bubbleEl.childNodes.length) {
		bubbleEl.parentElement.remove();
		return;
	}
	const parts = textPartsOf(turn);
	if (keep && parts.length && !messages.some((m) => m.id === id)) {
		messages.push({
			id,
			role: 'assistant',
			content: parts.map((p) => p.text).join('\n\n'),
			parts,
			createdAt: new Date().toISOString(),
		});
	}
}

function endTurn(options) {
	finalizeStream(options);
	setBusy(false);
}

// ── New conversation ─────────────────────────────────────────────────────────
/**
 * Point the client at conversation `id`. The conversation id names the
 * Durable Object, so this is a reconnect: the old socket is detached first
 * (so its close does not trigger a retry against the old id) and the agent
 * sends the stored transcript once the new one opens.
 */
function openConversation(id, { existing = false } = {}) {
	endTurn();
	clearHint();
	messages = [];
	pendingImages = [];
	updatePreviewStrip();
	instanceId = id;
	localStorage.setItem('ib_instance', instanceId);
	syncUrl();
	renderAll();
	if (existing) showLoading();
	reconnectNow();
	renderHistory();
}

/**
 * Until a stored conversation arrives. Without it, opening an old chat first
 * showed the "start a new chat" screen, as if the messages were gone.
 */
function showLoading() {
	const text = document.querySelector('#empty p');
	if (!text) return;
	text.textContent = 'Loading conversation…';
	clearTimeout(loadingTimer);
	loadingTimer = setTimeout(() => {
		if (messages.length === 0 && !streaming) renderAll();
	}, RPC_TIMEOUT_MS);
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

function isSignedOutResponse(res) {
	return res.type === 'opaqueredirect' || res.status === 401 || res.status === 403;
}

// ── Conversation history (D1 index, shared with the Android app) ───────────────
async function api(path, init = {}) {
	const res = await fetch(path, {
		...init,
		credentials: 'same-origin',
		// Signed out, Cloudflare Access redirects to its login page on another
		// origin. Followed, that surfaces only as "Failed to fetch".
		redirect: 'manual',
		headers: { Accept: 'application/json', ...(init.body ? { 'Content-Type': 'application/json' } : {}) },
	});
	if (isSignedOutResponse(res)) {
		signedOut = true;
		if (!isOpen()) setConnected(false);
		throw new Error('you are signed out. Reload the page to sign in again.');
	}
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
		// It may be gone despite the error: show what the server has.
		loadHistory();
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
			if (c.id !== instanceId) openConversation(c.id, { existing: true });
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

// ── WebSocket ─────────────────────────────────────────────────────────────────
const isOpen = () => !!ws && ws.readyState === WebSocket.OPEN;

/** Drop the current socket without letting its close schedule a retry. */
function dropSocket() {
	clearTimeout(retryTimer);
	clearTimeout(probeTimer);
	if (!ws) return;
	const old = ws;
	ws = null;
	old.onopen = null;
	old.onclose = null;
	old.onerror = null;
	old.onmessage = null;
	old.close();
}

function reconnectNow() {
	dropSocket();
	// What is on the page is a partial copy; the agent replays the real one.
	if (busy) endTurn({ keep: false });
	retryCount = 0;
	retryDelay = 1000;
	setConnected(false);
	connect();
}

/** Tell "signed out" apart from "offline": both only look like a failed socket. */
async function checkSignedOut() {
	try {
		const res = await fetch('/api/conversations?limit=1', { credentials: 'same-origin', redirect: 'manual' });
		if (!isSignedOutResponse(res) || isOpen()) return;
		signedOut = true;
		setConnected(false);
	} catch {
		// Offline, which the retries already cover.
	}
}

function connect() {
	clearTimeout(retryTimer);
	const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
	const keyParam = IB_PARAMS.apiKey ? `?ib_key=${encodeURIComponent(IB_PARAMS.apiKey)}` : '';
	const socket = new WebSocket(
		`${proto}//${location.host}/agents/chat-agent/${encodeURIComponent(instanceId)}${keyParam}`,
	);
	ws = socket;
	let opened = false;

	ws.onopen = () => {
		opened = true;
		retryCount = 0;
		retryDelay = 1000;
		setConnected(true);
		clearHint();
	};

	ws.onclose = () => {
		// A socket replaced by openConversation() must not schedule a retry.
		if (ws !== socket) return;
		ws = null;
		clearTimeout(probeTimer);
		// The turn carries on in the agent. Leave what has arrived on the page;
		// reconnecting brings the rest (see resumeStream).
		endTurn({ keep: false });
		retryCount++;
		setConnected(false);
		if (!opened) checkSignedOut();
		retryTimer = setTimeout(connect, retryDelay);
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
		clearTimeout(probeTimer);
		onAgentMessage(data, socket);
	};
}

/**
 * Pick up a reply that is being written while this page (re)connects.
 *
 * The agent announces it and then sends this connection nothing more about the
 * chat until the announcement is acknowledged. Unacknowledged, a reload in the
 * middle of a reply showed an empty page until that reply had finished. The
 * stored transcript is not pushed in this case either, so fetch it first.
 */
async function resumeStream(requestId, socket) {
	let stored = null;
	try {
		stored = await api(`/agents/chat-agent/${encodeURIComponent(instanceId)}/get-messages`);
	} catch (err) {
		console.warn('[history] could not load the transcript:', err.message);
	}
	// Switched conversation or dropped again while that loaded.
	if (ws !== socket || socket.readyState !== WebSocket.OPEN) return;
	endTurn({ keep: false });
	if (Array.isArray(stored)) {
		messages = stored;
		renderAll();
	}
	setBusy(true);
	activeRequestId = requestId;
	cancelledRequestId = null;
	socket.send(JSON.stringify({ type: 'cf_agent_stream_resume_ack', id: requestId }));
}

/**
 * After sleep or a network change a socket can look open and be dead. Ask the
 * agent for a sign of life, and reconnect if none comes.
 */
function checkConnection() {
	if (signedOut) return;
	if (!isOpen()) {
		if (!ws || ws.readyState !== WebSocket.CONNECTING) reconnectNow();
		return;
	}
	if (busy) return;
	clearTimeout(probeTimer);
	probeTimer = setTimeout(reconnectNow, PROBE_TIMEOUT_MS);
	// Any cheap call does: only the fact that something answers matters.
	ws.send(JSON.stringify({ type: 'rpc', id: `probe-${Date.now()}`, method: 'memoryList', args: ['ping', 1] }));
}

window.addEventListener('online', reconnectNow);
document.addEventListener('visibilitychange', () => {
	if (document.visibilityState === 'visible') checkConnection();
});

/** Chunks worth opening a bubble for when `start` was missed. */
const CONTENT_CHUNK_RE = /^(?:text-delta|tool-)/;

function onAgentMessage(data, socket) {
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

		case 'cf_agent_stream_resuming':
			if (data.id && data.id !== activeRequestId) resumeStream(data.id, socket);
			break;

		case 'cf_agent_use_chat_response': {
			const { id: reqId } = data;
			if (reqId && reqId === cancelledRequestId) break;

			const { chunk, error, done } = readFrame(data);
			if (chunk?.type === 'start') {
				startStream(chunk.messageId ?? reqId);
			} else if (chunk) {
				if (!streaming && CONTENT_CHUNK_RE.test(chunk.type)) startStream(reqId);
				if (streaming && applyChunk(streaming.turn, chunk)) scheduleRender();
			}
			if (error) {
				finalizeStream();
				addNotice(`Something went wrong: ${error}`, 'error');
			}
			if (done) {
				endTurn();
				// A new thread now has a title; an old one moved to the top.
				if (historyOpen) setTimeout(loadHistory, INDEX_SETTLE_MS);
			}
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
	if ((!text && !pendingImages.length) || busy) return;
	if (!isOpen()) {
		showHint(
			signedOut
				? 'You are signed out. Use “Sign in” at the top; your message will still be here.'
				: 'Not connected yet. Your message is still here, so send it again in a moment.',
		);
		return;
	}
	clearHint();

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
	scrollBottom({ force: true });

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
 * Aborts the turn in flight. Frames already on their way are ignored from here
 * (see cancelledRequestId), so the local streaming state is ended right away
 * rather than when the agent confirms.
 */
function stop() {
	const requestId = activeRequestId;
	if (!requestId) return;
	cancelledRequestId = requestId;
	if (ws && ws.readyState === WebSocket.OPEN) {
		ws.send(JSON.stringify({ type: 'cf_agent_chat_request_cancel', id: requestId }));
	}
	endTurn();
	addNotice('Stopped');
}

// ── Input events ───────────────────────────────────────────────────────────
inputEl.addEventListener('input', () => {
	inputEl.style.height = 'auto';
	inputEl.style.height = Math.min(inputEl.scrollHeight, 160) + 'px';
});

inputEl.addEventListener('keydown', (e) => {
	// isComposing: Enter is picking a word in an input method, not sending.
	if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
		e.preventDefault();
		send();
	}
});

sendBtn.addEventListener('click', () => {
	if (busy) stop();
	else send();
	// Back to the text box, except on touch, where that pops the keyboard up.
	if (!matchMedia('(pointer: coarse)').matches) inputEl.focus();
});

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
	if (e.key !== 'Escape') return;
	if (lightbox.classList.contains('open')) lightbox.classList.remove('open');
	else if (historyOpen) toggleHistory(false);
	else if (addonsOpen) toggleAddons(false);
});

document.getElementById('addons-btn').addEventListener('click', () => toggleAddons());
document.getElementById('addons-close').addEventListener('click', () => toggleAddons(false));
document.getElementById('addons-backdrop').addEventListener('click', () => toggleAddons(false));
document.getElementById('addons-connect-btn').addEventListener('click', connectServer);
document.getElementById('addons-url').addEventListener('keydown', (e) => {
	if (e.key === 'Enter') connectServer();
});

const draft = sessionStorage.getItem(DRAFT_KEY);
if (draft) inputEl.value = draft;
sessionStorage.removeItem(DRAFT_KEY);

showEmpty();
syncUrl();
connect();
detectHistory();
