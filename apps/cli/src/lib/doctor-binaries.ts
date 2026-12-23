import fs from 'node:fs';
import type { EngineClient } from '#/lib/engine-client.ts';

type EngineBinary = Awaited<
	ReturnType<EngineClient['harnesses']['binaries']>
>[number];

export type BinaryComparison = {
	backend: string;
	command: string;
	enginePath: string | undefined;
	shellPath: string | undefined;
	matches: boolean;
};

function isSameFile(first: string, second: string): boolean {
	if (first === second) return true;
	return (
		fs.existsSync(first) &&
		fs.existsSync(second) &&
		fs.realpathSync(first) === fs.realpathSync(second)
	);
}

/** Leaves out backends that neither side can find. */
export function compareBinaries(
	engineBinaries: ReadonlyArray<EngineBinary>,
	findInShell: (command: string) => string | undefined,
): ReadonlyArray<BinaryComparison> {
	return engineBinaries.flatMap((entry) => {
		const enginePath = entry.binaryPath;
		const shellPath = findInShell(entry.command);
		if (enginePath === undefined && shellPath === undefined) return [];
		return [
			{
				backend: entry.backend,
				command: entry.command,
				enginePath,
				shellPath,
				matches:
					enginePath !== undefined &&
					shellPath !== undefined &&
					isSameFile(enginePath, shellPath),
			},
		];
	});
}

export function renderBinariesReport(
	report: ReadonlyArray<BinaryComparison>,
): string {
	if (report.length === 0) {
		return 'No backend CLIs found by the engine or your shell.';
	}
	const differing = report.filter((entry) => !entry.matches);
	const matching = report
		.filter((entry) => entry.matches)
		.map((entry) => `- \`${entry.backend}\`: ${entry.enginePath}`);
	if (differing.length === 0) {
		return [
			'The engine and your shell find the same backend CLIs.',
			'',
			...matching,
		].join('\n');
	}
	return [
		'**Warning:** the engine and your shell find different backend CLIs, which may be different versions.',
		'',
		...differing.flatMap((entry) => [
			`- \`${entry.backend}\` (\`${entry.command}\`)`,
			`  - engine: ${entry.enginePath ?? 'not found'}`,
			`  - shell: ${entry.shellPath ?? 'not found'}`,
		]),
		'',
		"The background service follows your login shell's `PATH`, so put the copy you want first there. An on-demand or foreground engine keeps the `PATH` it was started with; restart it from this shell.",
		...(matching.length === 0 ? [] : ['', 'Same in both:', '', ...matching]),
	].join('\n');
}
