// ── Chat turn state ─────────────────────────────────────────────────────────
//
// What one assistant turn has produced so far, built from the agent's
// `cf_agent_use_chat_response` frames. Kept apart from index.js, and free of
// the DOM, so the protocol handling can be unit tested.

/**
 * Split a response frame into its stream chunk, its error and whether it ends
 * the turn.
 *
 * On failure the agent sends `{ error: true, body: "<plain text>" }`. The body
 * is not JSON, so parsing every body as a chunk threw the message away, and
 * returning early on that failure also skipped `done`: the page then sat on
 * "Stop" for good.
 */
export function readFrame(data) {
	const done = !!data.done;
	if (data.error) return { chunk: null, error: String(data.body || 'The request failed.'), done };
	if (!data.body) return { chunk: null, error: null, done };
	try {
		const chunk = JSON.parse(data.body);
		if (chunk?.type === 'error') {
			return { chunk: null, error: String(chunk.errorText ?? chunk.error ?? 'The request failed.'), done };
		}
		return { chunk, error: null, done };
	} catch {
		return { chunk: null, error: String(data.body), done };
	}
}

export function createTurn() {
	return { parts: [] };
}

function findTool(turn, toolCallId) {
	return turn.parts.find((p) => p.type === 'tool' && p.toolCallId === toolCallId);
}

/** Apply one stream chunk. Returns true when there is something new to draw. */
export function applyChunk(turn, chunk) {
	switch (chunk?.type) {
		case 'text-start':
			turn.parts.push({ type: 'text', id: chunk.id, text: '' });
			return false;

		case 'text-delta': {
			const delta = chunk.delta ?? chunk.textDelta ?? '';
			let part = turn.parts.at(-1);
			if (part?.type !== 'text' || part.id !== chunk.id) {
				part = turn.parts.findLast((p) => p.type === 'text' && p.id === chunk.id);
			}
			if (!part) {
				part = { type: 'text', id: chunk.id, text: '' };
				turn.parts.push(part);
			}
			part.text += delta;
			return delta !== '';
		}

		// Input start and input available describe the same call: one entry.
		case 'tool-input-start':
		case 'tool-input-available':
		case 'tool-call':
			if (!findTool(turn, chunk.toolCallId)) {
				turn.parts.push({
					type: 'tool',
					toolCallId: chunk.toolCallId,
					name: toolLabel(chunk.toolName ?? chunk.name),
					state: 'running',
				});
			}
			return true;

		case 'tool-output-available':
		case 'tool-result': {
			const tool = findTool(turn, chunk.toolCallId);
			if (tool) tool.state = 'done';
			return !!tool;
		}

		// A failed tool is not the end of the turn: the model reads the error
		// and carries on, often by trying something else.
		case 'tool-input-error':
		case 'tool-output-error':
		case 'tool-error': {
			let tool = findTool(turn, chunk.toolCallId);
			if (!tool) {
				tool = { type: 'tool', toolCallId: chunk.toolCallId, name: toolLabel(chunk.toolName ?? chunk.name) };
				turn.parts.push(tool);
			}
			tool.state = 'failed';
			tool.error = String(chunk.errorText ?? chunk.error ?? 'failed');
			return true;
		}

		default:
			return false;
	}
}

/** `tool_85AlcCsE_lookup` → `lookup`: the middle part is the MCP server's id. */
export function toolLabel(name) {
	return String(name || 'tool').replace(/^tool_.{8}_(?=.)/, '');
}

/** The same drawable parts for a message that came back from storage. */
export function partsOfMessage(msg) {
	if (!Array.isArray(msg.parts)) {
		return typeof msg.content === 'string' && msg.content ? [{ type: 'text', text: msg.content }] : [];
	}
	const parts = [];
	for (const p of msg.parts) {
		if (p.type === 'text') {
			if (p.text) parts.push({ type: 'text', text: p.text });
		} else if (p.type === 'dynamic-tool' || p.type?.startsWith('tool-')) {
			const failed = p.state === 'output-error';
			parts.push({
				type: 'tool',
				toolCallId: p.toolCallId,
				name: toolLabel(p.toolName ?? p.type.replace(/^tool-/, '')),
				state: failed ? 'failed' : 'done',
				...(failed ? { error: String(p.errorText ?? 'failed') } : {}),
			});
		}
	}
	return parts;
}

/** Non-empty text parts, as the message format the agent stores. */
export function textPartsOf(turn) {
	return turn.parts.filter((p) => p.type === 'text' && p.text.trim()).map((p) => ({ type: 'text', text: p.text }));
}
