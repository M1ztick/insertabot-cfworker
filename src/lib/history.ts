/**
 * Guard the server's copy of assistant messages against lossy client copies.
 *
 * Every chat request carries the client's whole history, and AIChatAgent
 * upserts it over the stored one by message id. Some clients (the Android app
 * up to and including a4f7ec1) only keep the text of an assistant reply, so
 * each new message used to overwrite the stored reply with a text-only copy:
 * the tool calls and tool results the model relied on vanished from history,
 * and on the next turn the model no longer knew what it had already done.
 *
 * The rule here is deliberately narrow so it can never block a real update:
 * an incoming assistant message is replaced by the stored copy only when the
 * stored copy carries tool or reasoning parts and the incoming copy carries
 * neither. The server's own writes always include the tool and reasoning parts
 * of the snapshot they extend, and a client that reports a client-side tool
 * result carries tool parts, so neither path is affected.
 */

/** Minimal structural shape; accepts ai@7 UIMessage. */
export interface HistoryMessage {
	id: string;
	role: string;
	parts?: unknown[];
}

function partType(part: unknown): string {
	if (part && typeof part === 'object' && typeof (part as { type?: unknown }).type === 'string') {
		return (part as { type: string }).type;
	}
	return '';
}

function isToolPart(type: string): boolean {
	return type.startsWith('tool-') || type === 'dynamic-tool';
}

function hasWorkParts(message: HistoryMessage): boolean {
	return (message.parts ?? []).some((p) => {
		const type = partType(p);
		return isToolPart(type) || type === 'reasoning';
	});
}

/**
 * Return `incoming` with any lossy assistant copies swapped for the stored
 * version. Order and membership are unchanged; only message bodies differ.
 */
export function preferServerWork<T extends HistoryMessage>(incoming: readonly T[], stored: readonly T[]): T[] {
	if (stored.length === 0) return [...incoming];
	const storedById = new Map(stored.map((m) => [m.id, m]));
	let replaced = 0;

	const result = incoming.map((message) => {
		if (message.role !== 'assistant') return message;
		const prior = storedById.get(message.id);
		if (!prior || prior.role !== 'assistant') return message;
		if (hasWorkParts(prior) && !hasWorkParts(message)) {
			replaced++;
			return prior;
		}
		return message;
	});

	if (replaced > 0) {
		console.log(`[history] kept server copy of ${replaced} assistant message(s) a client sent without its tool work`);
	}
	return result;
}
