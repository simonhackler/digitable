import { expect, test } from '@playwright/test';
import {
	openOpfsSeedPage,
	readOpfsText,
	saveOpfsStoragePreference,
	seedProjects,
	writeOpfsFiles
} from './helpers/opfs';

type EditorWindow = Window & {
	__svgEditorApi: {
		selectElementById(id: string): void;
		_unsafe: {
			rawCanvas(): {
				getSvgContent(): SVGSVGElement;
				moveSelectedElements(x: number, y: number, undo: boolean): void;
			};
		};
	};
};

function findArtworkPoint(group: Element) {
	const box = group.getBoundingClientRect();
	for (let y = Math.max(0, box.top); y < Math.min(innerHeight, box.bottom); y += 4)
		for (let x = Math.max(0, box.left); x < Math.min(innerWidth, box.right); x += 4)
			if (group.contains(document.elementFromPoint(x, y))) return { x, y };
	throw new Error('No selectable map artwork');
}

test('moving detailed map artwork remains responsive and preserves its path data', async ({
	page
}) => {
	test.setTimeout(120_000);
	await seedProjects(page, { projectNames: ['map'] });
	await page.goto('/app/games/map/decks/map/editor?e2e');
	await page.waitForFunction(() => Boolean((window as EditorWindow).__svgEditorApi));
	const file = '/map/components/map/front.svg';
	const source = await readOpfsText(page, file);
	await test.step('selection jitter creates no undo entry and dragging saves only the group transform', async () => {
		const group = page.locator('#svgcanvas #g1120');
		const point = await group.evaluate(findArtworkPoint);
		const original = await group.getAttribute('transform');
		if (!original) throw new Error('Expected the map group to have a transform');
		const undo = page.getByRole('button', { name: 'Undo', exact: true });
		await page.mouse.click(point.x, point.y);
		const selected = Date.now();
		await page.mouse.down();
		await page.mouse.move(point.x + 1, point.y);
		await page.mouse.up();
		await expect(undo).toBeDisabled();
		await expect(group).toHaveAttribute('transform', original);
		expect(Date.now() - selected).toBeLessThan(1000);

		await page.mouse.down();
		await page.mouse.move(point.x + 24, point.y + 18, { steps: 4 });
		const start = Date.now();
		await page.mouse.up();
		await page.evaluate(
			() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
		);
		const elapsed = Date.now() - start;
		test
			.info()
			.annotations.push({ type: 'benchmark', description: `map group release ${elapsed}ms` });
		expect(elapsed).toBeLessThan(1000);
		const moved = await group.getAttribute('transform');
		expect(moved).not.toBe(original);
		const expected = source.replace(
			`id="g1120" transform="${original}"`,
			`id="g1120" transform="${moved}"`
		);
		expect(expected !== source).toBe(true);
		await expect
			.poll(async () => (await readOpfsText(page, file)) === expected, { timeout: 15000 })
			.toBe(true);
		await undo.click();
		await expect
			.poll(async () => (await readOpfsText(page, file)) === source, { timeout: 15000 })
			.toBe(true);
	});
	const path = await page.evaluate(() => {
		const api = (window as EditorWindow).__svgEditorApi;
		const path = Array.from(api._unsafe.rawCanvas().getSvgContent().querySelectorAll('path')).sort(
			(a, b) => (b.getAttribute('d')?.length ?? 0) - (a.getAttribute('d')?.length ?? 0)
		)[0];
		if (!path?.id) throw new Error('The map artwork path is missing an editor ID');
		return { id: path.id };
	});
	const original = await page.evaluate(
		({ source, id }) => {
			const path = new DOMParser().parseFromString(source, 'image/svg+xml').getElementById(id);
			return { data: path?.getAttribute('d'), transform: path?.getAttribute('transform') };
		},
		{ source, id: path.id }
	);
	const timings = await page.evaluate(async (id) => {
		const api = (window as EditorWindow).__svgEditorApi;
		const started = performance.now();
		api.selectElementById(id);
		const selected = performance.now();
		api._unsafe.rawCanvas().moveSelectedElements(30, 20, true);
		const moved = performance.now();
		await new Promise<void>((resolve) =>
			requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
		);
		return {
			select: selected - started,
			move: moved - selected,
			responsive: performance.now() - started
		};
	}, path.id);
	const duration = Math.round(timings.responsive);
	test
		.info()
		.annotations.push({ type: 'benchmark', description: `move detailed map path ${duration}ms` });
	expect(duration).toBeLessThan(5000);
	await expect(async () => {
		const saved = await readOpfsText(page, '/map/components/map/front.svg');
		const result = await page.evaluate(
			({ saved, id }) => {
				const path = new DOMParser().parseFromString(saved, 'image/svg+xml').getElementById(id);
				return { data: path?.getAttribute('d'), transform: path?.getAttribute('transform') };
			},
			{ saved, id: path.id }
		);
		expect(
			result.data === original.data,
			'Moving artwork must preserve its saved path commands'
		).toBe(true);
		expect(result.transform).not.toBe(original.transform);
	}).toPass({ timeout: 15_000 });
	await page.getByRole('button', { name: 'Undo', exact: true }).click();
	await expect(async () => {
		const saved = await readOpfsText(page, '/map/components/map/front.svg');
		const restored = await page.evaluate(
			({ saved, id }) => {
				const path = new DOMParser().parseFromString(saved, 'image/svg+xml').getElementById(id);
				return { data: path?.getAttribute('d'), transform: path?.getAttribute('transform') };
			},
			{ saved, id: path.id }
		);
		expect(restored.data === original.data).toBe(true);
		expect(restored.transform).toBe(original.transform);
	}).toPass({ timeout: 15_000 });
});

test('Spreadsheet and Layout show the latest map panel move without a reload', async ({ page }) => {
	test.setTimeout(120_000);
	await seedProjects(page, { projectNames: ['map'] });
	await page.goto('/app/games/map/decks/map/editor?e2e');
	await page.waitForFunction(() => Boolean((window as EditorWindow).__svgEditorApi));
	const panel = page.locator('#svgcanvas #g1203');
	const original = await panel.getAttribute('transform');
	const point = await panel.evaluate(findArtworkPoint);
	await page.mouse.move(point.x, point.y);
	await page.mouse.down();
	await page.mouse.move(point.x + 28, point.y + 13, { steps: 4 });
	await page.mouse.up();
	const moved = await panel.getAttribute('transform');
	if (!moved || moved === original) throw new Error('The map panel did not move');

	// Follow the toolbar links so the same project session supplies both views.
	await page.getByTitle('Open Spreadsheet editor').click();
	await expect(page.locator('[data-card-previews] #g1203').first()).toHaveAttribute(
		'transform',
		moved,
		{ timeout: 15_000 }
	);
	await page.getByTitle('Open Layout editor').click();
	await expect(panel).toHaveAttribute('transform', moved, { timeout: 15_000 });
});

test('dragging an untransformed detailed path saves a transform and supports undo and redo', async ({
	page
}) => {
	const points =
		Array.from({ length: 1200 }, (_, index) => {
			const angle = (index * Math.PI * 2) / 1200;
			return `${index ? 'L' : 'M'}${(50 + Math.cos(angle) * 40).toFixed(3)},${(50 + Math.sin(angle) * 40).toFixed(3)}`;
		}).join(' ') + ' Z';
	const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100" viewBox="0 0 100 100"><path id="art" d="${points}" fill="#2255aa"/></svg>`;
	await openOpfsSeedPage(page);
	await writeOpfsFiles(page, {
		'/path-move/game.json': JSON.stringify({
			name: 'Path move',
			description: 'Detailed artwork',
			minPlayers: 1,
			maxPlayers: 4,
			tags: []
		}),
		'/path-move/components/cards/front.svg': svg,
		'/path-move/components/cards/back.svg': svg,
		'/path-move/components/cards/data.csv': 'id,label\ncard,Example\n'
	});
	await saveOpfsStoragePreference(page);
	await page.goto('/app/games/path-move/decks/cards/editor?e2e');
	await page.waitForFunction(() => Boolean((window as EditorWindow).__svgEditorApi));
	const original = await page.evaluate(() => {
		const path = (window as EditorWindow).__svgEditorApi._unsafe
			.rawCanvas()
			.getSvgContent()
			.querySelector('#art') as SVGPathElement;
		const length = path.getTotalLength();
		return Array.from({ length: 8 }, (_, index) => {
			const point = path.getPointAtLength((length * index) / 8);
			return { x: point.x, y: point.y };
		});
	});
	const art = page.locator('#svgcanvas #art');
	const box = await art.boundingBox();
	if (!box) throw new Error('The artwork is not available for dragging');
	const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
	await page.mouse.move(point.x, point.y);
	await page.mouse.down();
	await page.mouse.move(point.x + 40, point.y + 20, { steps: 3 });
	await page.mouse.up();
	let transform: string | null = null;
	await expect(async () => {
		const saved = await readOpfsText(page, '/path-move/components/cards/front.svg');
		const result = await page.evaluate((saved) => {
			const path = new DOMParser()
				.parseFromString(saved, 'image/svg+xml')
				.getElementById('art') as unknown as SVGPathElement;
			const length = path.getTotalLength();
			return {
				transform: path.getAttribute('transform'),
				points: Array.from({ length: 8 }, (_, index) => {
					const point = path.getPointAtLength((length * index) / 8);
					return { x: point.x, y: point.y };
				})
			};
		}, saved);
		for (const [index, point] of result.points.entries()) {
			expect(point.x).toBeCloseTo(original[index].x, 1);
			expect(point.y).toBeCloseTo(original[index].y, 1);
		}
		expect(result.transform).toBeTruthy();
		transform = result.transform!;
	}).toPass({ timeout: 15_000 });
	for (const action of ['Undo', 'Redo']) {
		await page.getByRole('button', { name: action, exact: true }).click();
		await expect(async () => {
			const saved = await readOpfsText(page, '/path-move/components/cards/front.svg');
			const result = await page.evaluate((saved) => {
				const path = new DOMParser()
					.parseFromString(saved, 'image/svg+xml')
					.getElementById('art') as unknown as SVGPathElement;
				const length = path.getTotalLength();
				return {
					transform: path.getAttribute('transform'),
					points: Array.from({ length: 8 }, (_, index) => {
						const point = path.getPointAtLength((length * index) / 8);
						return { x: point.x, y: point.y };
					})
				};
			}, saved);
			for (const [index, point] of result.points.entries()) {
				expect(point.x).toBeCloseTo(original[index].x, 1);
				expect(point.y).toBeCloseTo(original[index].y, 1);
			}
			expect(result.transform).toBe(action === 'Undo' ? null : transform);
		}).toPass({ timeout: 15_000 });
	}
});
