import { defineConfig } from 'tsdown';

export default defineConfig({
	entry: { 'client/index': 'src/client.ts' },
	outDir: 'lib',
	format: 'esm',
	platform: 'node',
	tsconfig: 'tsconfig.client.json',
	dts: { resolve: ['@oagent/client'] },
	clean: true,
	fixedExtension: false,
	deps: { alwaysBundle: ['@oagent/client'] },
});
