import { defineConfig } from 'jsrepo';
import oxfmt from '@jsrepo/transform-oxfmt';
import type { FormatConfig } from 'oxfmt';
import config from '../../.oxfmtrc.json';

export default defineConfig({
	registries: [
		'https://github.com/simonhackler/svelte-file-explorer',
		'@ieedan/shadcn-svelte-extras'
	],
	paths: {
		'*': '$lib/blocks',
		ui: '$lib/components/ui',
		actions: '$lib/actions',
		hooks: '$lib/hooks',
		utils: '$lib/utils',
		'file-browser': '$lib/components/file-browser',
		lib: 'src/lib/blocks'
	},
	transforms: [oxfmt(config as FormatConfig)]
});
