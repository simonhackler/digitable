import { readFile } from 'node:fs/promises';
import { stringifyAutomergeUrl, type BinaryDocumentId } from '@automerge/automerge-repo';
import {
	classifyProjectFile,
	componentDataMaterializer,
	gameMetadataMaterializer
} from '@digitable/project';
import { parseSvgDocument } from '@svg-table/svgeditor/document';
import { DOMParser } from '@xmldom/xmldom';
import { expect, it } from 'vitest';
import { materialize } from './rules/input';

// Exercise the structured archive boundary without a browser, sync service or broker.
const project = new URL('../../../../../projects/crazy-eights/', import.meta.url);
const paths = [
	'game.json',
	'game.ts',
	'setup/table.svg',
	'components/playing/data.csv',
	'components/playing/front.svg',
	'components/playing/back.svg'
];
const source = await readFile(new URL('game.ts', project), 'utf8');
const file = (path: string, value: unknown) => ({
	path,
	contentBase64: Buffer.from(JSON.stringify(value)).toString('base64')
});
const members = paths.map((path) => {
	const { kind, componentName } = classifyProjectFile(path)!;
	return {
		id: kind === 'game-metadata' ? '$metadata' : crypto.randomUUID(),
		path,
		kind,
		componentId: componentName ? 'deck' : undefined,
		url: stringifyAutomergeUrl(crypto.getRandomValues(new Uint8Array(16)) as BinaryDocumentId)
	};
});
const files = await Promise.all(
	members
		.filter(({ path }) => path !== 'game.ts')
		.map(async ({ path, kind }) => {
			const text = await readFile(new URL(path, project), 'utf8');
			if (kind === 'game-metadata')
				return file(path, gameMetadataMaterializer.parse(text, { hash: path }));
			if (kind === 'component-data')
				return file(path, componentDataMaterializer.parse(text, { hash: path }));
			return file(path, parseSvgDocument(text, { parser: new DOMParser() }));
		})
);

function build(content: string) {
	return materialize('crazy-eights', [
		file('.digitable-publication.json', {
			pin: { version: 1, members },
			components: { deck: { name: 'playing' } }
		}),
		file('game.ts', { type: 'text-file', schemaVersion: 1, content }),
		...files
	]);
}

it('derives deterministic geometry and private card fields without running authored code', async () => {
	const code = `${source}\nthrow new Error('must never execute');`;
	const input = await build(code);
	expect(await build(code)).toEqual(input);
	expect(input.source).toBe(code);
	expect(input.table.nodes.ha.card?.fields).toMatchObject({ suit: 'Hearts', rank: 'A' });
	expect(input.table.bindings).toEqual({ stock: 'stock', discard: 'discard' });
	expect(input.layout.customTableSvg).toBeNull();
	expect(input.layout.table.placements).toEqual([]);
	expect(JSON.stringify(input.layout)).not.toContain('Hearts');
	expect(input.entries).toHaveLength(105);
	expect(input.entries[0]).toEqual({ side: 'background', width: 1000, height: 680 });
	expect(input.entries[1]).toEqual({
		side: 'front',
		cardId: 'ha',
		width: 250,
		height: 349,
		cardWidth: 63,
		cardHeight: 88
	});
});

it('checks review status and metadata player limits against the submitted game', async () => {
	await expect(
		build(source.replace('playerView: {', 'playerView: { needsReview: true,'))
	).rejects.toThrow(/Needs review/);
	await expect(build(source.replace('maxPlayers: 4', 'maxPlayers: 5'))).rejects.toThrow(
		/player range/
	);
});
