import { describe, expect, test } from 'bun:test';
import { jobPromptPart } from './job-prompt-part.ts';

const job = { id: 'job-1', prompt: 'hello', createdAt: 5 };

describe('jobPromptPart', () => {
	test('renders an oagent prompt as a user message', () => {
		expect(jobPromptPart({ ...job, origin: 'oagent' })).toEqual({
			kind: 'user',
			id: 'job-1:prompt',
			jobId: 'job-1',
			text: 'hello',
			createdAt: 5,
		});
	});

	test('renders a remote prompt as a remote steer message', () => {
		expect(jobPromptPart({ ...job, origin: 'remote' })).toEqual({
			kind: 'steer',
			source: 'remote',
			id: 'job-1:prompt',
			jobId: 'job-1',
			text: 'hello',
			createdAt: 5,
		});
	});
});
