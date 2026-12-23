import { expect, test } from 'bun:test';
import { mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compareBinaries, renderBinariesReport } from './doctor-binaries.ts';

test('reports a backend the engine and shell resolve differently', () => {
	const report = compareBinaries(
		[
			{
				backend: 'claude',
				command: 'claude-agent-acp',
				binaryPath: '/npm/claude-agent-acp',
			},
			{ backend: 'grok', command: 'grok', binaryPath: undefined },
			{ backend: 'pi', command: 'pi-acp', binaryPath: undefined },
		],
		(command) => (command === 'grok' ? undefined : `/github/${command}`),
	);
	expect(report.map((entry) => [entry.backend, entry.matches])).toEqual([
		['claude', false],
		['pi', false],
	]);
	const text = renderBinariesReport(report);
	expect(text).toContain('engine: /npm/claude-agent-acp');
	expect(text).toContain('shell: /github/claude-agent-acp');
	expect(text).toContain('engine: not found');
});

test('a symlink to the same file is a match', () => {
	const directory = mkdtempSync(join(tmpdir(), 'doctor-binaries-'));
	const target = join(directory, 'target');
	const link = join(directory, 'link');
	writeFileSync(target, '');
	symlinkSync(target, link);
	const report = compareBinaries(
		[{ backend: 'opencode', command: 'opencode', binaryPath: target }],
		() => link,
	);
	expect(report.map((entry) => entry.matches)).toEqual([true]);
	expect(renderBinariesReport(report)).not.toContain('Warning');
});
