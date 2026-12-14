import { describe, it, expect } from 'vitest';
import { preferServerWork, type HistoryMessage } from '../src/lib/history';

const user = (id: string, text: string): HistoryMessage => ({ id, role: 'user', parts: [{ type: 'text', text }] });
const textReply = (id: string, text: string): HistoryMessage => ({
	id,
	role: 'assistant',
	parts: [{ type: 'text', text }],
});
const toolReply = (id: string, text: string): HistoryMessage => ({
	id,
	role: 'assistant',
	parts: [
		{ type: 'step-start' },
		{ type: 'tool-read_file', toolCallId: 't1', state: 'output-available', input: { path: 'a' }, output: 'contents' },
		{ type: 'text', text },
	],
});

describe('preferServerWork', () => {
	it('keeps the stored reply when a client sends it back without its tool parts', () => {
		const stored = [user('u1', 'read a'), toolReply('a1', 'done')];
		const incoming = [user('u1', 'read a'), textReply('a1', 'done'), user('u2', 'next')];
		const out = preferServerWork(incoming, stored);
		expect(out[1]).toBe(stored[1]);
		expect(out.map((m) => m.id)).toEqual(['u1', 'a1', 'u2']);
	});

	it('keeps the stored reply when the client copy has client-side notes appended to the text', () => {
		const stored = [toolReply('a1', 'done')];
		const incoming = [textReply('a1', 'done\n\n_[read_file failed: timeout]_')];
		expect(preferServerWork(incoming, stored)[0]).toBe(stored[0]);
	});

	it('accepts a server write that extends the stored snapshot', () => {
		const stored = [toolReply('a1', 'partial')];
		const finalCopy = toolReply('a1', 'partial and the rest');
		expect(preferServerWork([finalCopy], stored)[0]).toBe(finalCopy);
	});

	it('accepts a text-only reply when the stored copy is text-only too', () => {
		const stored = [textReply('a1', 'first')];
		const updated = textReply('a1', 'first, finished');
		expect(preferServerWork([updated], stored)[0]).toBe(updated);
	});

	it('keeps the stored reply when only reasoning is lost', () => {
		const stored: HistoryMessage[] = [
			{ id: 'a1', role: 'assistant', parts: [{ type: 'reasoning', text: 'think' }, { type: 'text', text: 'hi' }] },
		];
		expect(preferServerWork([textReply('a1', 'hi')], stored)[0]).toBe(stored[0]);
	});

	it('never touches user messages or messages the server has not seen', () => {
		const stored = [user('u1', 'old')];
		const incoming = [user('u1', 'edited'), textReply('new', 'x')];
		expect(preferServerWork(incoming, stored)).toEqual(incoming);
	});

	it('passes everything through when nothing is stored yet', () => {
		const incoming = [user('u1', 'hi')];
		expect(preferServerWork(incoming, [])).toEqual(incoming);
	});
});
