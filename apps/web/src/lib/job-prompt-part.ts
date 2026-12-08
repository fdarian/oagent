import type { TimelinePart } from '@/lib/event-adapter.ts';

/** A remote job's prompt is the message typed on claude.ai, so it renders like other remote messages. */
export function jobPromptPart(job: {
	id: string;
	origin: 'oagent' | 'remote';
	prompt: string;
	createdAt: number;
}): TimelinePart & { jobId: string } {
	const base = {
		id: `${job.id}:prompt`,
		jobId: job.id,
		text: job.prompt,
		createdAt: job.createdAt,
	};
	return job.origin === 'remote'
		? { ...base, kind: 'steer', source: 'remote' }
		: { ...base, kind: 'user' };
}
