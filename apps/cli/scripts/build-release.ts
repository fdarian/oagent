import fs from 'node:fs';
import { compileBinary } from './compile';
import { prepareAssets } from './prepare-assets';

const labels = ['darwin-arm64', 'darwin-x64', 'linux-x64', 'linux-arm64'];

function runOrThrow(command: string[], errorPrefix: string): void {
	const result = Bun.spawnSync(command);
	if (result.exitCode !== 0) {
		const stderr = result.stderr.toString();
		const stdout = result.stdout.toString();
		throw new Error(
			`${errorPrefix} (exit ${result.exitCode})\n${stderr.length > 0 ? stderr : stdout}`,
		);
	}
}

// Bun's AOT compiler can't cross-compile, so this builds only the host's platform;
// the release workflow runs it once per platform.
const label = `${process.platform}-${process.arch}`;
if (!labels.includes(label))
	throw new Error(`No release binary is published for '${label}'`);

const outDir = `dist/bin/${label}`;
const releaseDir = 'dist/releases';
fs.mkdirSync(outDir, { recursive: true });
fs.mkdirSync(releaseDir, { recursive: true });

await prepareAssets();
await compileBinary({
	outfile: `${outDir}/oagent`,
	production: process.argv.includes('--prod'),
});

runOrThrow([`${outDir}/oagent`, '--version'], `'${label}' binary does not run`);
runOrThrow(
	[
		'tar',
		'-czf',
		`${releaseDir}/oagent-${label}.tar.gz`,
		'-C',
		outDir,
		'oagent',
	],
	`tar failed for '${label}'`,
);
