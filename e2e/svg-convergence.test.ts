import { expect, test, type Page } from '@playwright/test';
import { openOpfsSeedPage, saveOpfsStoragePreference, writeOpfsFiles } from './helpers/opfs';

type EditorWindow = Window & {
	__svgEditorApi: {
		selectElementById(id: string): void;
		setFill(color: string): void;
		setStroke(color: string): void;
		getSvg(): string;
	};
};

async function colors(page: Page) {
	return page.evaluate(() => {
		const svg = (window as EditorWindow).__svgEditorApi.getSvg();
		const shape = new DOMParser().parseFromString(svg, 'image/svg+xml').querySelector('#shape');
		return { fill: shape?.getAttribute('fill'), stroke: shape?.getAttribute('stroke') };
	});
}

test('remote SVG edits restore earlier values after local changes and persist on reload', async ({
	page,
	context
}) => {
	await openOpfsSeedPage(page);
	const svg =
		'<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><rect id="shape" x="10" y="10" width="50" height="50" fill="#ff0000" stroke="#000000"/></svg>';
	await writeOpfsFiles(page, {
		'/svg-convergence/game.json': JSON.stringify({
			name: 'SVG convergence',
			description: 'Shared SVG',
			minPlayers: 1,
			maxPlayers: 4,
			tags: []
		}),
		'/svg-convergence/components/cards/front.svg': svg,
		'/svg-convergence/components/cards/back.svg': svg,
		'/svg-convergence/components/cards/data.csv': 'id,label\ncard,Example\n'
	});
	await saveOpfsStoragePreference(page);
	const url = '/app/games/svg-convergence/decks/cards/editor?e2e';
	await page.goto(url);
	await page.waitForFunction(() => Boolean((window as EditorWindow).__svgEditorApi));
	const peer = await context.newPage();
	await peer.goto(url);
	await peer.waitForFunction(() => Boolean((window as EditorWindow).__svgEditorApi));
	for (const combined of [false, true]) {
		await page.evaluate(() => {
			const api = (window as EditorWindow).__svgEditorApi;
			api.selectElementById('shape');
			api.setFill('#0000ff');
		});
		await expect.poll(() => colors(peer)).toMatchObject({ fill: '#0000ff' });
		await peer.evaluate((combined) => {
			const api = (window as EditorWindow).__svgEditorApi;
			api.selectElementById('shape');
			api.setFill('#ff0000');
			if (combined) api.setStroke('#00ff00');
		}, combined);
		await expect
			.poll(() => colors(page))
			.toEqual({ fill: '#ff0000', stroke: combined ? '#00ff00' : '#000000' });
	}
	await page.reload();
	await page.waitForFunction(() => Boolean((window as EditorWindow).__svgEditorApi));
	await expect.poll(() => colors(page)).toEqual({ fill: '#ff0000', stroke: '#00ff00' });
});
