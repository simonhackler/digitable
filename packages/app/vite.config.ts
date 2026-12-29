import tailwindcss from '@tailwindcss/vite';
import { sveltekit } from '@sveltejs/kit/vite';
import { fileURLToPath } from 'node:url';
import { build, defineConfig, type Plugin } from 'vite';
import wasm from 'vite-plugin-wasm';

const port = Number(process.env.PORT ?? '5173');

// The opaque playtest frame cannot import app modules. Bundle the trusted engine
// and table helpers as a self-contained worker prelude, without any project code.
function codeRuntime(): Plugin {
	const id = 'virtual:code-runtime';
	return {
		name: 'code-runtime',
		resolveId(name) {
			if (name === id) return '\0' + id;
		},
		async load(name) {
			if (name !== '\0' + id) return;
			const entry = fileURLToPath(new URL('./src/lib/code-flow/runtime.ts', import.meta.url));
			const result = await build({
				configFile: false,
				publicDir: false,
				logLevel: 'error',
				define: { 'process.env.NODE_ENV': '"production"' },
				build: {
					write: false,
					lib: { entry, name: 'CodeFlow', formats: ['iife'] }
				}
			});
			const bundle = Array.isArray(result) ? result[0] : result;
			if (!('output' in bundle)) throw new Error('Expected a one-off worker build');
			const chunk = bundle.output[0];
			if (chunk.type !== 'chunk' || chunk.imports.length || chunk.dynamicImports.length)
				throw new Error('The Code Flow worker must be self-contained.');
			for (const file of chunk.moduleIds) if (!file.startsWith('\0')) this.addWatchFile(file);
			return `export default ${JSON.stringify(chunk.code)};`;
		}
	};
}

export default defineConfig({
	build: {
		target: 'esnext',
		sourcemap: true
	},
	optimizeDeps: {
		exclude: ['@automerge/automerge', '@automerge/subduction'],
		// The initial scan misses the worker entry and lazy deck controls.
		// Optimizing them on first use would reload every open project tab.
		include: [
			'@automerge/automerge-repo-subduction/base64',
			'@lucide/svelte/icons/chevron-up',
			'@lucide/svelte/icons/loader-circle',
			'hash-wasm',
			'typescript',
			'elkjs/lib/elk-api.js'
		]
	},
	server: {
		port,
		strictPort: true
	},
	preview: {
		port,
		strictPort: true
	},
	worker: {
		format: 'es',
		plugins: () => [wasm()]
	},
	plugins: [
		codeRuntime(),
		wasm(),
		tailwindcss(),
		sveltekit()
		// {
		// 	name: 'full-reload',
		// 	handleHotUpdate({ server }) {
		// 		// send a “full‑reload” event instead of HMR update
		// 		server.ws.send({ type: 'full-reload' });
		// 		return [];
		// 	}
		// }
	]
});
