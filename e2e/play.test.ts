import { expect, test, type Page, type Request, type Response } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { Client } from '../packages/game-server/node_modules/@colyseus/sdk/build/index.mjs';
import type { BoardGameRoomState } from '../packages/game-server/src/sync/schema/MyRoomState';
import type { RulesChoice } from '../packages/table/src/rules';
import { signUp as createUser } from './helpers/auth';
import {
	createPlaytestRoom,
	joinPlaytestRoom,
	openPlaytestRoomList
} from './helpers/playtest-room';
import {
	openOpfsSeedPage,
	readOpfsText,
	saveOpfsStoragePreference,
	seedPixiProject,
	writeBufferToOPFS,
	writeCurrentWorkspaceMarker,
	writeOpfsFiles,
	writeOpfsText
} from './helpers/opfs';
import {
	pixiBounds,
	pixiClick,
	pixiContentBounds,
	pixiDragTo,
	pixiPoint,
	pixiSlotPoint,
	pixiState,
	waitForHandCard,
	waitForPixi
} from './helpers/pixi';

const playtestAppOrigin = process.env.PLAYTEST_APP_ORIGIN ?? '';
// Full VM CI: enable RULES_ENABLED=1 on the broker-backed app and test
// runner, then run e2e/play.test.ts and e2e/rules-publication.test.ts.
const hostedRules = process.env.RULES_ENABLED === '1';

function appPath(pathname: string) {
	return `${playtestAppOrigin}/app${pathname}`;
}

async function openPixiProject(page: Page, projectSlug: string) {
	await seedPixiProject(page, projectSlug);
	await page.goto(`/app/games/${projectSlug}/play?e2e=1`);
	await waitForPixi(page);
}

async function setProjectPlayerLimits(
	page: Page,
	projectSlug: string,
	minPlayers: number,
	maxPlayers: number
) {
	await writeBufferToOPFS(
		page,
		`/${projectSlug}/game.json`,
		Buffer.from(
			JSON.stringify(
				{
					name: 'Pixi Play Smoke',
					minPlayers,
					maxPlayers,
					description: 'Minimal fixture project for Pixi play E2E coverage.',
					tags: ['E2E', 'Pixi'],
					digitableVersion: '0.0.1'
				},
				null,
				2
			)
		)
	);
}

async function openPixiSmokeTest(page: Page) {
	await openPixiProject(page, 'pixi-play-smoke');
}

async function playSurfaceMetrics(page: Page) {
	return page.evaluate(() => {
		const canvas = document.querySelector('canvas');
		const parent = canvas?.parentElement;
		if (!canvas || !parent) return null;
		const canvasRect = canvas.getBoundingClientRect();
		const parentRect = parent.getBoundingClientRect();
		const doc = document.documentElement;
		return {
			canvasHeight: canvasRect.height,
			canvasWidth: canvasRect.width,
			documentHeight: doc.scrollHeight,
			documentWidth: doc.scrollWidth,
			parentHeight: parentRect.height,
			parentWidth: parentRect.width,
			viewportHeight: window.innerHeight,
			viewportWidth: window.innerWidth
		};
	});
}

async function expectPlaySurfaceFitsViewport(page: Page) {
	await expect
		.poll(async () => {
			const metrics = await playSurfaceMetrics(page);
			if (!metrics) return null;
			return {
				canvasMatchesParent:
					Math.abs(metrics.canvasWidth - metrics.parentWidth) <= 1 &&
					Math.abs(metrics.canvasHeight - metrics.parentHeight) <= 1,
				hasHorizontalOverflow: metrics.documentWidth > metrics.viewportWidth + 1,
				hasVerticalOverflow: metrics.documentHeight > metrics.viewportHeight + 1
			};
		})
		.toEqual({
			canvasMatchesParent: true,
			hasHorizontalOverflow: false,
			hasVerticalOverflow: false
		});
}

async function pixiAspectRatio(page: Page, id: string) {
	const bounds = await pixiBounds(page, id);
	return bounds.width / bounds.height;
}

function escapeSvgAttribute(value: string) {
	return value
		.replaceAll('&', '&amp;')
		.replaceAll('<', '&lt;')
		.replaceAll('>', '&gt;')
		.replaceAll('"', '&quot;');
}

function placementSvg(input: {
	id: string;
	type: 'deck' | 'card';
	deckName: string;
	label: string;
	x: number;
	y: number;
	rotation?: number;
	cardIds?: string[];
	cardId?: string;
	initialShuffle?: boolean;
}) {
	const visualX = input.x - 55;
	const visualY = input.y - 75;
	const cardAttr =
		input.type === 'card' ? ` data-card-id="${escapeSvgAttribute(input.cardId ?? '')}"` : '';
	const deckAttr =
		input.type === 'deck'
			? ` data-card-ids="${escapeSvgAttribute(JSON.stringify(input.cardIds ?? []))}"`
			: '';
	const shuffleAttr = input.initialShuffle ? ' data-initial-shuffle="true"' : '';
	return [
		`  <g id="${escapeSvgAttribute(input.id)}" data-digitable-kind="placement" data-digitable-type="${input.type}" data-deck-name="${escapeSvgAttribute(input.deckName)}"${cardAttr}${deckAttr}${shuffleAttr} data-label="${escapeSvgAttribute(input.label)}" data-svgedit-resizable="false" transform="translate(${visualX} ${visualY}) rotate(${input.rotation ?? 0} 55 75)">`,
		'    <rect x="0" y="0" width="110" height="150" rx="10"/>',
		'  </g>'
	].join('\n');
}

const setupPlayProjectSlug = 'setup-play-smoke';
const setupPlayDeckName = 'western';

const setupPlayCards = {
	initDeck: 'init-deck-card',
	initSlot: 'init-slot-card',
	initTable: 'init-table-card',
	rotationTable: 'rotation-table-card',
	rotationSlot: 'rotation-slot-card',
	cameraFiller: 'camera-filler-card',
	cameraDraw: 'camera-draw-card',
	flipTable: 'flip-table-card',
	acceptFiller: 'accept-filler-card',
	acceptDraw: 'accept-draw-card',
	stackFillerOne: 'stack-filler-one-card',
	stackFillerTwo: 'stack-filler-two-card',
	stackDraw: 'stack-draw-card',
	rejectFiller: 'reject-filler-card',
	rejectDraw: 'reject-draw-card',
	rejectAcceptedOther: 'reject-accepted-other-card',
	dragFiller: 'drag-filler-card',
	dragDraw: 'drag-draw-card'
} as const;

function setupPlayCardId(cardId: string) {
	return `${setupPlayDeckName}:${cardId}`;
}

function setupSlotCellTargetId(slotId: string, cellIndex = 0) {
	return `${slotId}:cell:${cellIndex}`;
}

function setupSlotSvg(input: {
	id: string;
	label: string;
	x: number;
	y: number;
	rotation?: number;
	acceptedCardIds?: string[];
	slotContents?: (
		| { type: 'card'; deckName: string; cardId: string }
		| { type: 'deck'; deckName: string; shuffle?: boolean }
	)[];
}) {
	const slotContents = escapeSvgAttribute(JSON.stringify(input.slotContents ?? []));
	const acceptedCardIds = escapeSvgAttribute(JSON.stringify(input.acceptedCardIds ?? []));
	return [
		`  <g id="${escapeSvgAttribute(input.id)}" data-digitable-kind="slot" data-label="${escapeSvgAttribute(input.label)}" data-accepted-deck-names="[]" data-accepted-card-ids="${acceptedCardIds}" data-slot-layout-mode="horizontal-flex" data-slot-visible-count="2" data-slot-gap="16" data-slot-card-size="content-card" data-slot-contents="${slotContents}" data-svgedit-resizable="false" transform="translate(${input.x} ${input.y}) rotate(${input.rotation ?? 0} 118 75)">`,
		'    <rect x="0" y="0" width="236" height="150" rx="12"/>',
		'  </g>'
	].join('\n');
}

function sharedSetupTableSvg() {
	const c = setupPlayCards;
	const deckPlacement = (id: string, label: string, x: number, y: number, cardIds: string[]) =>
		placementSvg({
			id,
			type: 'deck',
			deckName: setupPlayDeckName,
			cardIds: cardIds.map(setupPlayCardId),
			x,
			y,
			label
		});
	const cardPlacement = (
		id: string,
		label: string,
		cardId: string,
		x: number,
		y: number,
		rotation = 0
	) =>
		placementSvg({
			id,
			type: 'card',
			deckName: setupPlayDeckName,
			cardId: setupPlayCardId(cardId),
			x,
			y,
			rotation,
			label
		});

	return [
		'<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="700" viewBox="0 0 1000 700" role="img" aria-label="Digitable table setup" data-digitable-table="true" data-preset-id="custom">',
		deckPlacement('init-deck', 'Initial deck', 120, 120, [c.initDeck, c.initSlot, c.initTable]),
		cardPlacement('init-table-card', 'Initial table card', c.initTable, 330, 120, 90),
		cardPlacement('rotation-table-card', 'Rotation card', c.rotationTable, 330, 340),
		cardPlacement('flip-table-card', 'Flip card', c.flipTable, 600, 120),
		deckPlacement('camera-deck', 'Camera deck', 120, 340, [c.cameraFiller, c.cameraDraw]),
		deckPlacement('accept-deck', 'Accept deck', 120, 560, [c.acceptFiller, c.acceptDraw]),
		deckPlacement('stack-back-deck', 'Stack back deck', 960, 340, [
			c.stackFillerOne,
			c.stackFillerTwo,
			c.stackDraw
		]),
		deckPlacement('reject-deck', 'Reject deck', 820, 560, [c.rejectFiller, c.rejectDraw]),
		deckPlacement('drag-deck', 'Drag deck', 820, 120, [c.dragFiller, c.dragDraw]),
		setupSlotSvg({
			id: 'init-slot',
			label: 'Initial slot',
			x: 500,
			y: 255,
			rotation: 90,
			slotContents: [
				{ type: 'card', deckName: setupPlayDeckName, cardId: setupPlayCardId(c.initSlot) }
			]
		}),
		setupSlotSvg({
			id: 'rotation-slot',
			label: 'Rotation slot',
			x: 650,
			y: 255,
			rotation: 90,
			slotContents: [
				{ type: 'card', deckName: setupPlayDeckName, cardId: setupPlayCardId(c.rotationSlot) }
			]
		}),
		setupSlotSvg({
			id: 'accept-slot',
			label: 'Accept slot',
			x: 260,
			y: 450,
			acceptedCardIds: [setupPlayCardId(c.acceptDraw)]
		}),
		setupSlotSvg({
			id: 'reject-slot',
			label: 'Reject slot',
			x: 650,
			y: 450,
			acceptedCardIds: [setupPlayCardId(c.rejectAcceptedOther)]
		}),
		setupSlotSvg({
			id: 'drag-slot',
			label: 'Drag slot',
			x: 650,
			y: 40,
			acceptedCardIds: [setupPlayCardId(c.dragDraw)]
		}),
		'</svg>'
	].join('\n');
}

async function writeSharedSetupPlayProject(page: Page) {
	await openOpfsSeedPage(page);

	const cardRows = Object.entries(setupPlayCards).map(
		([label, id]) => `${id},${label.replace(/[A-Z]/g, (match) => ` ${match}`).trim()}`
	);
	await writeOpfsFiles(page, {
		[`/${setupPlayProjectSlug}/game.json`]: JSON.stringify(
			{
				name: 'Setup Play Smoke',
				minPlayers: 1,
				maxPlayers: 4,
				description: 'Minimal fixture project for setup play E2E coverage.',
				tags: ['E2E', 'Pixi']
			},
			null,
			'\t'
		),
		[`/${setupPlayProjectSlug}/rules.md`]: '# Setup Play Smoke\n',
		[`/${setupPlayProjectSlug}/components/${setupPlayDeckName}/front.svg`]: [
			'<svg xmlns="http://www.w3.org/2000/svg" width="63mm" height="88mm" viewBox="0 0 63 88">',
			' <rect width="63" height="88" fill="#f7efd9"/>',
			' <rect x="4" y="4" width="55" height="80" rx="4" fill="#fffdf7" stroke="#2f2419" stroke-width="2"/>',
			' <text id="label" x="31.5" y="44" text-anchor="middle" font-family="sans-serif" font-size="6" fill="#2f2419">Card</text>',
			'</svg>'
		].join('\n'),
		[`/${setupPlayProjectSlug}/components/${setupPlayDeckName}/back.svg`]: [
			'<svg xmlns="http://www.w3.org/2000/svg" width="63mm" height="88mm" viewBox="0 0 63 88">',
			' <rect width="63" height="88" fill="#2f2419"/>',
			' <rect x="4" y="4" width="55" height="80" rx="4" fill="#5a4633" stroke="#f7efd9" stroke-width="2"/>',
			' <text id="label" x="31.5" y="44" text-anchor="middle" font-family="sans-serif" font-size="8" fill="#f7efd9">Back</text>',
			'</svg>'
		].join('\n'),
		[`/${setupPlayProjectSlug}/components/${setupPlayDeckName}/data.csv`]: [
			'id,label',
			...cardRows
		].join('\n'),
		[`/${setupPlayProjectSlug}/setup/table.svg`]: sharedSetupTableSvg()
	});
	await writeCurrentWorkspaceMarker(page);
	await saveOpfsStoragePreference(page);
}

async function openSetupPlayProject(page: Page) {
	await writeSharedSetupPlayProject(page);
	await page.goto(`/app/games/${setupPlayProjectSlug}/play?e2e=1`);
	await waitForPixi(page);
}

const setupShuffleProjectSlug = 'setup-shuffle-smoke';

function setupShuffleTableSvg() {
	return [
		'<svg xmlns="http://www.w3.org/2000/svg" width="600" height="400" viewBox="0 0 600 400" role="img" aria-label="Digitable table setup" data-digitable-table="true" data-preset-id="custom">',
		placementSvg({
			id: 'table-stack',
			type: 'deck',
			deckName: 'table-deck',
			cardIds: ['table-deck:table-a', 'table-deck:table-b'],
			x: 120,
			y: 120,
			label: 'Table stack',
			initialShuffle: true
		}),
		setupSlotSvg({
			id: 'shuffle-slot',
			label: 'Shuffle slot',
			x: 300,
			y: 80,
			slotContents: [{ type: 'deck', deckName: 'slot-deck', shuffle: true }]
		}),
		'</svg>'
	].join('\n');
}

async function writeSetupShuffleProject(page: Page) {
	await openOpfsSeedPage(page);
	await writeOpfsText(
		page,
		`/${setupShuffleProjectSlug}/game.json`,
		JSON.stringify(
			{
				name: 'Setup Shuffle Smoke',
				minPlayers: 1,
				maxPlayers: 4,
				description: 'Minimal fixture project for shuffled setup stacks.',
				tags: ['E2E', 'Pixi']
			},
			null,
			'\t'
		)
	);
	await writeOpfsText(page, `/${setupShuffleProjectSlug}/rules.md`, '# Setup Shuffle Smoke\n');
	for (const deck of [
		{ name: 'table-deck', ids: ['table-a', 'table-b'] },
		{ name: 'slot-deck', ids: ['slot-a', 'slot-b'] }
	]) {
		await writeOpfsFiles(page, {
			[`/${setupShuffleProjectSlug}/components/${deck.name}/front.svg`]:
				'<svg xmlns="http://www.w3.org/2000/svg" width="63mm" height="88mm" viewBox="0 0 63 88"><rect width="63" height="88" fill="#f7efd9"/></svg>',
			[`/${setupShuffleProjectSlug}/components/${deck.name}/back.svg`]:
				'<svg xmlns="http://www.w3.org/2000/svg" width="63mm" height="88mm" viewBox="0 0 63 88"><rect width="63" height="88" fill="#2f2419"/></svg>',
			[`/${setupShuffleProjectSlug}/components/${deck.name}/data.csv`]: [
				'id,label',
				...deck.ids.map((id) => `${id},${id}`)
			].join('\n')
		});
	}
	await writeOpfsText(page, `/${setupShuffleProjectSlug}/setup/table.svg`, setupShuffleTableSvg());
	await writeCurrentWorkspaceMarker(page);
	await saveOpfsStoragePreference(page);
	await page.goto(`/app/games/${setupShuffleProjectSlug}/play?e2e=1`);
	await waitForPixi(page);
}

test('local play blocks when table setup is missing', async ({ page }) => {
	const projectSlug = 'missing-setup-play';
	await openOpfsSeedPage(page);
	await writeOpfsFiles(page, {
		[`/${projectSlug}/game.json`]: JSON.stringify(
			{
				name: 'Missing Setup Play',
				minPlayers: 1,
				maxPlayers: 4,
				description: 'Fixture project without a table setup.',
				tags: ['E2E', 'Pixi']
			},
			null,
			'\t'
		),
		[`/${projectSlug}/rules.md`]: '# Missing Setup Play\n',
		[`/${projectSlug}/components/western/front.svg`]:
			'<svg xmlns="http://www.w3.org/2000/svg" width="63mm" height="88mm" viewBox="0 0 63 88"><rect width="63" height="88" fill="#f7efd9"/></svg>',
		[`/${projectSlug}/components/western/back.svg`]:
			'<svg xmlns="http://www.w3.org/2000/svg" width="63mm" height="88mm" viewBox="0 0 63 88"><rect width="63" height="88" fill="#2f2419"/></svg>',
		[`/${projectSlug}/components/western/data.csv`]: 'id,label\ncard-1,Card\n'
	});
	await writeCurrentWorkspaceMarker(page);
	await saveOpfsStoragePreference(page);

	await page.goto(`/app/games/${projectSlug}/play?e2e=1`);
	await expect(page.getByRole('heading', { name: 'Table setup required' })).toBeVisible();
	await expect(page.getByText('setup/table.svg')).toBeVisible();
});

test('local play shuffles flagged setup stacks at start', async ({ page }) => {
	await page.addInitScript(() => {
		Math.random = () => 0;
	});
	await writeSetupShuffleProject(page);

	await expect
		.poll(
			async () => {
				const state = await pixiState(page);
				return {
					tableStack: state.stackComponentIds['table-stack'],
					slotStack: state.stackComponentIds['shuffle-slot:0:slot-deck']
				};
			},
			{ timeout: 20_000 }
		)
		.toEqual({
			tableStack: ['table-b', 'table-a'],
			slotStack: ['slot-b', 'slot-a']
		});
});

test.describe('setup-play-smoke local setup play project', () => {
	test('local play board journey initializes, rotates and flips cards', async ({ page }) => {
		test.setTimeout(60_000);
		const c = setupPlayCards;
		await openSetupPlayProject(page);

		await test.step('local play initializes visible items from table setup', async () => {
			await expect
				.poll(
					async () => {
						const state = await pixiState(page);
						return {
							hasInitDeck: state.visibleStackIds.includes('init-deck'),
							hasSlotCard: state.visibleBoardCardIds.includes(c.initSlot),
							hasTableCard: state.visibleBoardCardIds.includes(c.initTable),
							tableCardRotation: state.rotations[c.initTable],
							handCardCount: state.handCardIds.length
						};
					},
					{ timeout: 20_000 }
				)
				.toEqual({
					hasInitDeck: true,
					hasSlotCard: true,
					hasTableCard: true,
					tableCardRotation: { state: 90, visual: 90 },
					handCardCount: 0
				});
		});

		await test.step('local play rotates a selected board card with q and e', async () => {
			const tableCardId = c.rotationTable;
			const slotCardId = c.rotationSlot;
			await expect
				.poll(async () => (await pixiState(page)).visibleBoardCardIds, { timeout: 20_000 })
				.toContain(tableCardId);
			await pixiClick(page, tableCardId);
			const beforeContentBounds = await pixiContentBounds(page, tableCardId);
			await page.keyboard.press('E');

			await expect
				.poll(async () => {
					const state = await pixiState(page);
					return state.rotations[tableCardId];
				})
				.toEqual({ state: 90, visual: 90 });
			const rotatedContentBounds = await pixiContentBounds(page, tableCardId);
			const rotatedItemBounds = await pixiBounds(page, tableCardId);
			expect(
				Math.abs(rotatedContentBounds.centerX - beforeContentBounds.centerX)
			).toBeLessThanOrEqual(2);
			expect(
				Math.abs(rotatedContentBounds.centerY - beforeContentBounds.centerY)
			).toBeLessThanOrEqual(2);
			expect(
				Math.abs(rotatedItemBounds.centerX - rotatedContentBounds.centerX)
			).toBeLessThanOrEqual(6);
			expect(
				Math.abs(rotatedItemBounds.centerY - rotatedContentBounds.centerY)
			).toBeLessThanOrEqual(6);

			await page.keyboard.press('Q');
			await expect
				.poll(async () => {
					const state = await pixiState(page);
					return state.rotations[tableCardId];
				})
				.toEqual({ state: 0, visual: 0 });

			await page.keyboard.press('E');
			await page.keyboard.press('E');
			await expect
				.poll(async () => {
					const state = await pixiState(page);
					return state.rotations[tableCardId];
				})
				.toEqual({ state: 180, visual: 180 });
			const rotatedPoint = await pixiPoint(page, tableCardId);
			await pixiDragTo(page, tableCardId, { x: rotatedPoint.x + 120, y: rotatedPoint.y + 70 });
			await expect
				.poll(async () => {
					const state = await pixiState(page);
					return state.rotations[tableCardId];
				})
				.toEqual({ state: 180, visual: 180 });

			const slotPoint = await pixiPoint(page, slotCardId);
			await page.locator('canvas').dblclick({ position: slotPoint });
			await expect
				.poll(async () => {
					const state = await pixiState(page);
					return state.rotations[slotCardId];
				})
				.toEqual({ state: 90, visual: 90 });
			await page.keyboard.press('E');
			await expect
				.poll(async () => {
					const state = await pixiState(page);
					return state.rotations[slotCardId];
				})
				.toEqual({ state: 90, visual: 90 });
		});

		await test.step('local play keeps card back renderable after flipping', async () => {
			const tableCardId = c.flipTable;
			await expect
				.poll(async () => (await pixiState(page)).visibleBoardCardIds, { timeout: 20_000 })
				.toContain(tableCardId);
			await expect.poll(async () => pixiAspectRatio(page, tableCardId)).toBeCloseTo(110 / 150, 1);

			await expect
				.poll(async () => {
					const face = (await pixiState(page)).cardFaces[tableCardId];
					return face
						? {
								isFaceUp: face.isFaceUp,
								frontVisible: face.frontVisible,
								frontRenderable: face.frontRenderable,
								backVisible: face.backVisible,
								backRenderable: face.backRenderable,
								hasBackBounds: face.backWidth > 0 && face.backHeight > 0
							}
						: null;
				})
				.toEqual({
					isFaceUp: true,
					frontVisible: true,
					frontRenderable: true,
					backVisible: true,
					backRenderable: false,
					hasBackBounds: true
				});

			await pixiClick(page, tableCardId);
			await page.keyboard.press('F');
			await expect.poll(async () => pixiAspectRatio(page, tableCardId)).toBeCloseTo(110 / 150, 1);

			await expect
				.poll(async () => {
					const face = (await pixiState(page)).cardFaces[tableCardId];
					return face
						? {
								isFaceUp: face.isFaceUp,
								frontVisible: face.frontVisible,
								frontRenderable: face.frontRenderable,
								backVisible: face.backVisible,
								backRenderable: face.backRenderable,
								hasBackBounds: face.backWidth > 0 && face.backHeight > 0
							}
						: null;
				})
				.toEqual({
					isFaceUp: false,
					frontVisible: true,
					frontRenderable: false,
					backVisible: true,
					backRenderable: true,
					hasBackBounds: true
				});
		});
	});

	test('local play stacking journey combines singular board cards only with shift', async ({
		page
	}) => {
		test.setTimeout(60_000);
		const c = setupPlayCards;
		await openSetupPlayProject(page);

		// Use untouched cards rather than the moved/rotated and flipped board journey cards.
		await test.step('local setup stacks singular board cards only with shift', async () => {
			const sourceCardId = c.rotationTable;
			const targetCardId = c.flipTable;
			let initialStackCount = 0;
			await expect
				.poll(
					async () => {
						const state = await pixiState(page);
						initialStackCount = state.visibleStackIds.length;
						return {
							sourceVisible: state.visibleBoardCardIds.includes(sourceCardId),
							targetVisible: state.visibleBoardCardIds.includes(targetCardId)
						};
					},
					{ timeout: 20_000 }
				)
				.toEqual({
					sourceVisible: true,
					targetVisible: true
				});

			const targetPoint = await pixiPoint(page, targetCardId);
			await pixiDragTo(page, sourceCardId, targetPoint);
			await expect
				.poll(async () => {
					const state = await pixiState(page);
					return {
						sourceVisible: state.visibleBoardCardIds.includes(sourceCardId),
						targetVisible: state.visibleBoardCardIds.includes(targetCardId),
						stackCount: state.visibleStackIds.length
					};
				})
				.toEqual({
					sourceVisible: true,
					targetVisible: true,
					stackCount: initialStackCount
				});

			await pixiDragTo(page, sourceCardId, targetPoint, { key: 'Shift' });
			await expect
				.poll(async () => {
					const state = await pixiState(page);
					return {
						sourceVisible: state.visibleBoardCardIds.includes(sourceCardId),
						targetVisible: state.visibleBoardCardIds.includes(targetCardId),
						stackCount: state.visibleStackIds.length
					};
				})
				.toEqual({
					sourceVisible: false,
					targetVisible: false,
					stackCount: initialStackCount + 1
				});
		});
	});

	test('local play draws the dropped card first from a new face-up stack', async ({ page }) => {
		const sourceCardId = setupPlayCards.rotationTable;
		const targetCardId = setupPlayCards.flipTable;
		await openSetupPlayProject(page);
		await expect
			.poll(async () => (await pixiState(page)).visibleBoardCardIds, { timeout: 20_000 })
			.toEqual(expect.arrayContaining([sourceCardId, targetCardId]));

		await pixiDragTo(page, sourceCardId, await pixiPoint(page, targetCardId), { key: 'Shift' });
		let stackId: string | undefined;
		await expect
			.poll(async () => {
				stackId = Object.entries((await pixiState(page)).stackComponentIds).find(
					([, cards]) => cards.includes(sourceCardId) && cards.includes(targetCardId)
				)?.[0];
				return stackId;
			})
			.toBeDefined();

		await pixiClick(page, stackId!);
		await page.keyboard.press('d');
		await expect.poll(async () => (await pixiState(page)).handCardIds).toEqual([sourceCardId]);
		await expect
			.poll(async () => (await pixiState(page)).visibleBoardCardIds)
			.toContain(targetCardId);
	});

	test('local play hand journey accepts, returns, drags and rejects cards', async ({ page }) => {
		test.setTimeout(60_000);
		await openSetupPlayProject(page);

		await test.step('local setup slot accepts matching hand cards', async () => {
			const drawCardId = setupPlayCards.acceptDraw;
			await expect
				.poll(async () => (await pixiState(page)).visibleStackIds, { timeout: 20_000 })
				.toContain('accept-deck');
			await pixiClick(page, 'accept-deck');
			await page.keyboard.press('d');

			await expect.poll(async () => (await pixiState(page)).handCardIds).toContain(drawCardId);
			await pixiDragTo(page, drawCardId, await pixiSlotPoint(page, 'accept-slot'));
			await expect.poll(async () => (await pixiState(page)).handCardIds).toEqual([]);
			await expect
				.poll(async () => (await pixiState(page)).visibleBoardCardIds)
				.toContain(drawCardId);
		});

		await test.step('local setup returns cards to the top of face-down and face-up decks', async () => {
			const deckId = 'stack-back-deck';
			const { stackDraw: drawCardId, stackFillerOne, stackFillerTwo } = setupPlayCards;
			await expect
				.poll(async () => (await pixiState(page)).visibleStackIds, { timeout: 20_000 })
				.toContain(deckId);
			await pixiClick(page, deckId);
			await page.keyboard.press('d');

			await expect.poll(async () => (await pixiState(page)).handCardIds).toContain(drawCardId);
			const handContentBounds = await pixiContentBounds(page, drawCardId);
			expect(handContentBounds.width).toBeGreaterThan(70);
			expect(handContentBounds.height).toBeGreaterThan(100);
			await pixiDragTo(page, drawCardId, await pixiPoint(page, deckId));
			await expect.poll(async () => (await pixiState(page)).handCardIds).toEqual([]);
			await expect
				.poll(async () => (await pixiState(page)).visibleBoardCardIds)
				.toContain(drawCardId);
			await pixiDragTo(page, drawCardId, await pixiPoint(page, deckId), { key: 'Shift' });
			await expect
				.poll(async () => (await pixiState(page)).stackComponentIds[deckId])
				.toEqual([stackFillerOne, stackFillerTwo, drawCardId]);
			await expect
				.poll(async () => (await pixiState(page)).visibleBoardCardIds)
				.not.toContain(drawCardId);

			await pixiClick(page, deckId);
			await page.keyboard.press('f');
			await page.keyboard.press('d');
			await expect.poll(async () => (await pixiState(page)).handCardIds).toEqual([stackFillerOne]);
			await expect
				.poll(async () => (await pixiState(page)).stackComponentIds[deckId])
				.toEqual([stackFillerTwo, drawCardId]);
			await pixiDragTo(page, stackFillerOne, await pixiPoint(page, deckId), { key: 'Shift' });
			await expect
				.poll(async () => (await pixiState(page)).stackComponentIds[deckId])
				.toEqual([stackFillerOne, stackFillerTwo, drawCardId]);
			await expect.poll(async () => (await pixiState(page)).handCardIds).toEqual([]);
		});

		await test.step('local setup hand cards stay in hand on horizontal drags and enter slots on upward drags', async () => {
			const drawCardId = setupPlayCards.dragDraw;
			await expect
				.poll(async () => (await pixiState(page)).visibleStackIds, { timeout: 20_000 })
				.toContain('drag-deck');
			await pixiClick(page, 'drag-deck');
			await page.keyboard.press('d');
			await expect.poll(async () => (await pixiState(page)).handCardIds).toContain(drawCardId);

			const startPoint = await pixiPoint(page, drawCardId);
			const targetPoint = await pixiSlotPoint(page, 'drag-slot');
			const canvasBox = await page.locator('canvas').boundingBox();
			if (!canvasBox) throw new Error('Canvas is not visible');

			await page.mouse.move(canvasBox.x + startPoint.x, canvasBox.y + startPoint.y);
			await page.mouse.down();
			await page.mouse.move(canvasBox.x + startPoint.x + 24, canvasBox.y + startPoint.y);
			await page.mouse.up();
			await expect.poll(async () => (await pixiState(page)).handCardIds).toContain(drawCardId);

			const handPoint = await pixiPoint(page, drawCardId);
			await page.mouse.move(canvasBox.x + handPoint.x, canvasBox.y + handPoint.y);
			await page.mouse.down();
			await page.mouse.move(canvasBox.x + targetPoint.x, canvasBox.y + targetPoint.y, {
				steps: 12
			});
			await page.mouse.move(canvasBox.x + targetPoint.x, canvasBox.y + targetPoint.y);

			await expect.poll(async () => (await pixiState(page)).handCardIds).toEqual([]);
			await page.mouse.up();
			await expect
				.poll(async () => (await pixiState(page)).parentIds[drawCardId])
				.toBe(setupSlotCellTargetId('drag-slot'));
		});

		// Rejection leaves a card in hand, so keep it after the empty-hand scenarios.
		await test.step('local setup slot rejects nonmatching hand cards', async () => {
			const rejectedCardId = setupPlayCards.rejectDraw;
			await expect
				.poll(async () => (await pixiState(page)).visibleStackIds, { timeout: 20_000 })
				.toContain('reject-deck');
			await pixiClick(page, 'reject-deck');
			await page.keyboard.press('d');

			await expect.poll(async () => (await pixiState(page)).handCardIds).toContain(rejectedCardId);
			await pixiDragTo(page, rejectedCardId, await pixiSlotPoint(page, 'reject-slot'));
			await expect.poll(async () => (await pixiState(page)).handCardIds).toContain(rejectedCardId);
		});
	});

	test('local play camera journey uses view rotation when playing a hand card', async ({
		page
	}) => {
		test.setTimeout(60_000);
		await openSetupPlayProject(page);

		// Camera rotation changes the shared view, so this journey has its own boot.
		await test.step('local setup camera rotation is used when playing a hand card', async () => {
			const drawCardId = setupPlayCards.cameraDraw;
			await expect
				.poll(async () => (await pixiState(page)).visibleStackIds, { timeout: 20_000 })
				.toContain('camera-deck');
			await page.getByRole('button', { name: 'Rotate camera right' }).click();
			await expect.poll(async () => (await pixiState(page)).cameraRotation).toBe(90);

			await pixiClick(page, 'camera-deck');
			await page.keyboard.press('d');
			await expect.poll(async () => (await pixiState(page)).handCardIds).toContain(drawCardId);
			await pixiDragTo(page, drawCardId, { x: 640, y: 320 });

			await expect
				.poll(async () => {
					const state = await pixiState(page);
					return {
						playedCardIsVisible: state.visibleBoardCardIds.includes(drawCardId),
						handCardIds: state.handCardIds,
						rotation: state.rotations[drawCardId]
					};
				})
				.toEqual({
					playedCardIsVisible: true,
					handCardIds: [],
					rotation: { state: 270, visual: 270 }
				});
		});
	});
});

async function canvasPoint(page: Page, point: { x: number; y: number }) {
	const box = await page.locator('canvas').boundingBox();
	if (!box) {
		throw new Error('Canvas is not visible');
	}
	return {
		x: box.x + point.x,
		y: box.y + point.y
	};
}

async function setPenWidth(page: Page, width: number) {
	const slider = page.getByRole('slider', { name: 'Pen width' });
	await expect(slider).toBeVisible();
	const current = Number(await slider.inputValue());
	const step = Number((await slider.getAttribute('step')) ?? '1');
	const delta = width - current;
	const steps = Math.round(Math.abs(delta) / step);
	await slider.focus();
	for (let i = 0; i < steps; i += 1) {
		await page.keyboard.press(delta > 0 ? 'ArrowRight' : 'ArrowLeft');
	}
	await expect(slider).toHaveValue(String(width));
}

async function drawStrokeOnItem(page: Page, id: string, width?: number) {
	const point = await pixiPoint(page, id);
	const start = await canvasPoint(page, { x: point.x - 10, y: point.y - 8 });
	const end = await canvasPoint(page, { x: point.x + 10, y: point.y + 8 });

	await page.getByRole('button', { name: 'Pen tool' }).click();
	if (width !== undefined) {
		await setPenWidth(page, width);
	}
	await page.mouse.move(start.x, start.y);
	await page.mouse.down();
	await page.mouse.move(end.x, end.y, { steps: 2 });
	await page.mouse.up();
	await page.getByRole('button', { name: 'Select tool' }).click();
}

async function readFeedbackMarkdownFiles(page: Page, projectSlug: string) {
	return page.evaluate(async (projectSlug) => {
		const storage = navigator.storage as StorageManager & {
			getDirectory: () => Promise<FileSystemDirectoryHandle>;
		};
		const root = await storage.getDirectory();

		try {
			let dir = await root.getDirectoryHandle(projectSlug);
			dir = await dir.getDirectoryHandle('feedback');
			const files: string[] = [];

			async function collectMarkdown(directory: FileSystemDirectoryHandle) {
				for await (const [name, handle] of directory.entries()) {
					if (handle.kind === 'directory') {
						await collectMarkdown(handle);
					} else if (name.endsWith('.md')) {
						const file = await handle.getFile();
						files.push(await file.text());
					}
				}
			}

			await collectMarkdown(dir);
			return files;
		} catch {
			return [];
		}
	}, projectSlug);
}

async function readFeedbackMarkdownFilePaths(page: Page, projectSlug: string) {
	return page.evaluate(async (projectSlug) => {
		const storage = navigator.storage as StorageManager & {
			getDirectory: () => Promise<FileSystemDirectoryHandle>;
		};
		const root = await storage.getDirectory();

		try {
			let dir = await root.getDirectoryHandle(projectSlug);
			dir = await dir.getDirectoryHandle('feedback');
			const paths: string[] = [];

			async function collectMarkdown(directory: FileSystemDirectoryHandle, currentPath = '') {
				for await (const [name, handle] of directory.entries()) {
					const nextPath = currentPath ? `${currentPath}/${name}` : name;
					if (handle.kind === 'directory') {
						await collectMarkdown(handle, nextPath);
					} else if (name.endsWith('.md')) {
						paths.push(nextPath);
					}
				}
			}

			await collectMarkdown(dir);
			return paths;
		} catch {
			return [];
		}
	}, projectSlug);
}

async function signUp(page: Page) {
	await createUser(page.request, 'Playtest E2E', playtestAppOrigin);
}

// The print-resolution Western PNGs exceed the 8 MiB source budget. Scale
// the OPFS copies before the first project import, preserving each reference.
async function prepareWesternArtwork(page: Page) {
	await page.evaluate(async () => {
		const root = await navigator.storage.getDirectory();
		const project = await root.getDirectoryHandle('western-cards');
		const assets = await project.getDirectoryHandle('assets');
		for await (const entry of assets.values()) {
			if (entry.kind !== 'file' || !entry.name.endsWith('.png')) continue;
			const handle = await assets.getFileHandle(entry.name);
			const bitmap = await createImageBitmap(await handle.getFile(), {
				resizeWidth: 320,
				resizeQuality: 'high'
			});
			const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
			canvas.getContext('2d')!.drawImage(bitmap, 0, 0);
			bitmap.close();
			const writable = await handle.createWritable();
			await writable.write(await canvas.convertToBlob());
			await writable.close();
		}
	});
}

async function startPlaytestAndGetInvite(
	page: Page,
	projectSlug: string,
	password = '',
	rules?: 'western-cards' | 'western-draft'
) {
	if (rules) await prepareWesternArtwork(page);
	if (rules === 'western-draft') {
		const draft = await readFile(
			new URL('../packages/game-server/src/rules/draft.mts', import.meta.url),
			'utf8'
		);
		await writeOpfsText(
			page,
			`/${projectSlug}/game.ts`,
			draft.replace('@digitable/western-cards/setup', './setup/setup.generated')
		);
	}
	await page.goto(appPath(`/games/${projectSlug}/playtests`));
	await expect(page).toHaveURL(new RegExp(`/app/games/${projectSlug}/playtests`));
	await expect(page.getByRole('heading', { name: 'Playtests' })).toBeVisible({ timeout: 45_000 });
	if (rules) {
		await page.getByRole('button', { name: 'Share project' }).click();
		await page.getByRole('button', { name: 'Enable cloud sync' }).click();
		await expect(page.getByRole('button', { name: 'Create invitation' })).toBeVisible({
			timeout: 15_000
		});
		await page.keyboard.press('Escape');
	}
	await page.getByRole('button', { name: 'Create Playtest' }).click();
	const dialog = page.getByRole('dialog');
	await dialog.getByLabel('Name').fill('E2E playtest');
	if (rules) {
		await dialog.getByLabel('Play mode').selectOption('rules');
		await expect(dialog.getByText(/Rules ready · 2 players/)).toBeVisible({ timeout: 15_000 });
	}
	if (password) {
		await dialog.getByLabel('Password').fill(password);
	}
	await dialog.getByRole('button', { name: 'Create Playtest' }).click();
	const inviteInput = page.getByLabel('Playtest invite link').first();
	await expect(inviteInput).toHaveValue(/\/app\/playtests\/[0-9a-f-]+/, {
		timeout: rules ? 150_000 : 30_000
	});
	await expect(page.getByRole('link', { name: 'Open' }).first()).toHaveAttribute(
		'href',
		/\/app\/playtests\/[0-9a-f-]+$/
	);
	return inviteInput.inputValue();
}

async function unlockPlaytestInvite(page: Page, inviteUrl: string, password: string) {
	await page.goto(`${inviteUrl}?e2e=1`);
	await expect(page.getByRole('heading', { name: /Rooms for|Join this playtest/ })).toBeVisible();
	if (await page.getByRole('heading', { name: /Rooms for/ }).isVisible()) return;

	await page.getByLabel('Playtest password').fill(password);
	await page.getByRole('button', { name: 'Continue' }).click();
	await expect(page).toHaveURL(/\/app\/playtests\/[0-9a-f-]+\?e2e=1$/);
	await expect(page.getByRole('heading', { name: /Rooms for/ })).toBeVisible();
}

async function readyAndWaitForPixi(page: Page) {
	const readyButton = page.getByRole('button', { name: 'Ready' });
	if (await readyButton.isEnabled().catch(() => false)) {
		await readyButton.click();
	}
	await waitForPixi(page);
}

function collectPlaytestStartFailures(...pages: Page[]) {
	const failures: string[] = [];
	const matchmakeAfterReady = /\/matchmake\/(?:reconnect|joinById)\//;
	const cleanup: Array<() => void> = [];

	for (const page of pages) {
		const onPageError = (error: Error) => {
			failures.push(`page error: ${error.message}`);
		};
		const onRequestFailed = (request: Request) => {
			if (!matchmakeAfterReady.test(request.url())) return;
			failures.push(
				`request failed: ${request.url()} ${request.failure()?.errorText ?? ''}`.trim()
			);
		};
		const onResponse = (response: Response) => {
			if (!matchmakeAfterReady.test(response.url()) || response.ok()) return;
			failures.push(`response ${response.status()}: ${response.url()}`);
		};

		page.on('pageerror', onPageError);
		page.on('requestfailed', onRequestFailed);
		page.on('response', onResponse);
		cleanup.push(() => {
			page.off('pageerror', onPageError);
			page.off('requestfailed', onRequestFailed);
			page.off('response', onResponse);
		});
	}

	return {
		failures,
		stop: () => cleanup.forEach((remove) => remove())
	};
}

async function openAnonymousPlaytestInvite(
	page: Page,
	inviteUrl: string,
	name = 'Anonymous Playtester'
) {
	await page.goto(`${inviteUrl}?e2e=1`);
	await expect(page).toHaveURL(/\/app\/playtests\/[0-9a-f-]+\/join\?next=/);
	await expect(page.getByRole('heading', { name: 'Join this playtest' })).toBeVisible();
	await expect(page.getByRole('link', { name: 'Sign in' })).toHaveAttribute(
		'href',
		/\/sign-in\?next=%2Fapp%2Fplaytests%2F[0-9a-f-]+%3Fe2e%3D1$/
	);
	await expect(page.getByRole('link', { name: 'Continue as anonymous user' })).toHaveAttribute(
		'href',
		/\/app\/legal\/accept\?anonymous=playtest&next=%2Fapp%2Fplaytests%2F[0-9a-f-]+%3Fe2e%3D1$/
	);
	await page.getByRole('link', { name: 'Continue as anonymous user' }).click();
	await expect(page).toHaveURL(/\/app\/legal\/accept\?anonymous=playtest&next=/);
	await expect(
		page.getByRole('heading', { name: 'Review the current legal documents.' })
	).toBeVisible();
	await page.getByLabel('Your name').fill(name);
	await page.getByRole('checkbox').check();
	await page.getByRole('button', { name: 'Continue' }).click();
	await expect(page).toHaveURL(/\/app\/playtests\/[0-9a-f-]+\?e2e=1$/, { timeout: 20_000 });
	await expect(page.locator('[data-sidebar="sidebar"]')).toHaveCount(0);
	await expect(page.getByRole('heading', { name: /Rooms for/ })).toBeVisible();
}

test('card strokes are synced to the card and can be deleted', async ({ page }) => {
	test.setTimeout(60_000);
	await openPixiSmokeTest(page);

	let firstStackId: string | null = null;
	await expect
		.poll(
			async () => {
				const state = await pixiState(page);
				firstStackId = state.visibleStackIds[0] ?? null;
				return state.visibleStackIds.length;
			},
			{ timeout: 20_000 }
		)
		.toBe(1);

	expect(firstStackId).toBeTruthy();
	await pixiClick(page, firstStackId!);
	await page.keyboard.press('d');

	let boardCardId: string | null = null;
	await expect
		.poll(
			async () => {
				const state = await pixiState(page);
				boardCardId = state.visibleBoardCardIds[0] ?? null;
				return state.visibleBoardCardIds.length;
			},
			{ timeout: 20_000 }
		)
		.toBe(1);

	expect(boardCardId).toBeTruthy();
	await drawStrokeOnItem(page, boardCardId!, 0.5);

	let strokeId: string | null = null;
	await expect
		.poll(
			async () => {
				const state = await pixiState(page);
				strokeId = state.strokes[0]?.id ?? null;
				return state.strokes.map((stroke) => ({
					componentId: stroke.componentId,
					parentId: stroke.parentId,
					visible: stroke.visible,
					face: stroke.face,
					hasPoints: stroke.points > 1,
					width: stroke.width
				}));
			},
			{ timeout: 20_000 }
		)
		.toEqual([
			{
				componentId: boardCardId,
				parentId: boardCardId,
				visible: true,
				face: 'back',
				hasPoints: true,
				width: 0.5
			}
		]);

	await pixiDragTo(page, boardCardId!, { x: 640, y: 220 });

	await expect
		.poll(async () => {
			const state = await pixiState(page);
			return state.strokes[0]?.parentId;
		})
		.toBe(boardCardId);

	const point = await pixiPoint(page, boardCardId!);
	const click = await canvasPoint(page, point);
	await page.mouse.click(click.x, click.y);
	await page.getByRole('button', { name: 'Delete selected stroke' }).click();

	expect(strokeId).toBeTruthy();
	await expect
		.poll(async () => {
			const state = await pixiState(page);
			return state.strokes.some((stroke) => stroke.id === strokeId);
		})
		.toBe(false);
});

test('single-card source opens as a loose board card', async ({ page }) => {
	test.setTimeout(60_000);
	await openPixiProject(page, 'pixi-play-single-card');

	await expect
		.poll(
			async () => {
				const state = await pixiState(page);
				return {
					visibleStacks: state.visibleStackIds.length,
					visibleBoardCards: state.visibleBoardCardIds.length,
					handCards: state.handCardIds.length
				};
			},
			{ timeout: 20_000 }
		)
		.toEqual({
			visibleStacks: 0,
			visibleBoardCards: 1,
			handCards: 0
		});
});

test('a rejoining player can draw a card just played by another player', async ({
	page,
	browser
}) => {
	test.setTimeout(120_000);
	const guest = await browser.newPage({ baseURL: test.info().project.use.baseURL });
	const deck = 'stack-back-deck';
	const { stackDraw: first, stackFillerTwo: second, stackFillerOne: third } = setupPlayCards;
	try {
		await signUp(page);
		await writeSharedSetupPlayProject(page);
		const invite = await startPlaytestAndGetInvite(page, setupPlayProjectSlug);
		await createPlaytestRoom(page, invite, 'Play room');
		await signUp(guest);
		await joinPlaytestRoom(guest, invite, 'Play room');
		await page.getByRole('button', { name: 'Ready' }).click();
		await readyAndWaitForPixi(guest);
		await waitForPixi(page);
		const hostHand = guest.getByLabel('Playtest E2E hand');
		await expect.poll(async () => (await pixiState(page)).visibleStackIds).toContain(deck);
		await pixiClick(page, deck);
		await page.keyboard.press('d');
		await expect(hostHand).toHaveText('1');
		await page.keyboard.press('d');
		await expect(hostHand).toHaveText('2');
		await expect.poll(async () => (await pixiState(page)).texturedIds).toContain(second);
		await pixiDragTo(page, first, { x: 620, y: 220 });
		await expect.poll(async () => (await pixiState(page)).handCardIds).toEqual([second]);
		await expect(hostHand).toHaveText('1');

		// Rejoin after the first hand entry has been removed.
		await guest.reload();
		await waitForPixi(guest);
		await expect(hostHand).toHaveText('1');
		await pixiDragTo(page, second, { x: 720, y: 380 });
		await expect.poll(async () => (await pixiState(guest)).visibleBoardCardIds).toContain(second);
		await expect(hostHand).toHaveText('0');
		await pixiClick(page, third);
		await page.keyboard.press('d');
		await expect(hostHand).toHaveText('1');

		await pixiClick(guest, second);
		await guest.keyboard.press('d');
		await expect.poll(async () => (await pixiState(guest)).handCardIds).toEqual([second]);
		await expect.poll(async () => (await pixiState(page)).handCardIds).toEqual([third]);
	} finally {
		await guest.close();
	}
});

test('rapid draws from a three-card stack give two distinct playable cards', async ({ page }) => {
	await openPixiProject(page, 'pixi-play-three-card');
	await expect.poll(async () => (await pixiState(page)).visibleStackIds).toHaveLength(1);
	const [deck] = (await pixiState(page)).visibleStackIds;
	await pixiClick(page, deck);
	await page.keyboard.press('d');
	await page.keyboard.press('d');
	await expect.poll(async () => (await pixiState(page)).handCardIds).toHaveLength(2);
	const [first, second] = (await pixiState(page)).handCardIds;
	await pixiDragTo(page, first, { x: 640, y: 220 });
	await expect.poll(async () => (await pixiState(page)).handCardIds).toEqual([second]);
	await expect.poll(async () => (await pixiState(page)).visibleBoardCardIds).toContain(first);
});

test('drawing from a 3-card stack keeps the remaining deck visible', async ({ page }) => {
	test.setTimeout(60_000);
	await openPixiProject(page, 'pixi-play-three-card');

	let firstStackId: string | null = null;
	await expect
		.poll(
			async () => {
				const state = await pixiState(page);
				firstStackId = state.visibleStackIds[0] ?? null;
				return {
					visibleStacks: state.visibleStackIds.length,
					visibleBoardCards: state.visibleBoardCardIds.length,
					handCards: state.handCardIds.length
				};
			},
			{ timeout: 20_000 }
		)
		.toEqual({
			visibleStacks: 1,
			visibleBoardCards: 0,
			handCards: 0
		});

	expect(firstStackId).toBeTruthy();
	await pixiClick(page, firstStackId!);
	await page.keyboard.press('d');

	await expect
		.poll(
			async () => {
				const state = await pixiState(page);
				return {
					visibleStacks: state.visibleStackIds.length,
					visibleBoardCards: state.visibleBoardCardIds.length,
					handCards: state.handCardIds.length
				};
			},
			{ timeout: 20_000 }
		)
		.toEqual({
			visibleStacks: 1,
			visibleBoardCards: 0,
			handCards: 1
		});

	await page.keyboard.press('d');

	await expect
		.poll(
			async () => {
				const state = await pixiState(page);
				return {
					visibleStacks: state.visibleStackIds.length,
					visibleBoardCards: state.visibleBoardCardIds.length,
					handCards: state.handCardIds.length
				};
			},
			{ timeout: 20_000 }
		)
		.toEqual({
			visibleStacks: 0,
			visibleBoardCards: 1,
			handCards: 2
		});
});

test('western-cards play mode loads within budget and keeps the surface fixed to the viewport', async ({
	page
}) => {
	test.setTimeout(90_000);
	const coldPlayBudgetMs = 45_000;

	const seedStart = performance.now();
	await seedPixiProject(page, 'western-cards');
	const seedMs = performance.now() - seedStart;
	console.log(`western-cards OPFS seed benchmark: ${Math.round(seedMs)}ms`);
	test.info().annotations.push({
		type: 'benchmark',
		description: `western-cards OPFS seed ${Math.round(seedMs)}ms`
	});

	const pageErrors: string[] = [];
	const relevantConsoleIssues: string[] = [];
	page.on('pageerror', (error) => {
		pageErrors.push(error.message);
	});
	page.on('console', (message) => {
		const text = message.text();
		if (text.includes('await_waterfall') || text.includes('Card not found in hybrid results')) {
			relevantConsoleIssues.push(text);
		}
	});

	const start = performance.now();
	await page.goto('/app/games/western-cards/play?e2e=1');
	await waitForPixi(page);

	let firstStackId: string | null = null;
	await expect
		.poll(
			async () => {
				const state = await pixiState(page);
				firstStackId = state.visibleStackIds[0] ?? null;
				return state.visibleStackIds.length;
			},
			{ timeout: coldPlayBudgetMs }
		)
		.toBeGreaterThan(0);

	expect(firstStackId).toBeTruthy();
	await pixiClick(page, firstStackId!);
	await page.keyboard.press('d');
	await expect
		.poll(async () => {
			const state = await pixiState(page);
			return state.handCardIds.length;
		})
		.toBeGreaterThan(0);

	const loadMs = performance.now() - start;
	console.log(`western-cards play load benchmark: ${Math.round(loadMs)}ms`);
	await expect
		.poll(async () => {
			const state = await pixiState(page);
			return [firstStackId!, state.handCardIds[0]].every((id) => state.texturedIds?.includes(id));
		})
		.toBe(true);
	test.info().annotations.push({
		type: 'benchmark',
		description: `western-cards textured stack and hand ${Math.round(performance.now() - start)}ms`
	});
	test.info().annotations.push({
		type: 'benchmark',
		description: `western-cards play load ${Math.round(loadMs)}ms`
	});
	expect(pageErrors).toEqual([]);
	expect(relevantConsoleIssues).toEqual([]);
	expect(loadMs).toBeLessThan(coldPlayBudgetMs);

	await test.step('play surface stays fixed to the viewport while resizing', async () => {
		await expect(page.locator('canvas')).toBeVisible({ timeout: 20_000 });
		await expectPlaySurfaceFitsViewport(page);

		const before = await playSurfaceMetrics(page);
		expect(before).not.toBeNull();
		await page.evaluate(() => {
			const playSurface = document.querySelector('canvas')?.parentElement;
			if (playSurface) playSurface.style.width = 'calc(100% - 120px)';
		});

		await expect
			.poll(async () => {
				const after = await playSurfaceMetrics(page);
				if (!before || !after) return false;
				return Math.abs(after.canvasWidth - before.canvasWidth) > 20;
			})
			.toBe(true);
		await expectPlaySurfaceFitsViewport(page);
	});
});

test('a played card stays visible after being clicked again', async ({ page }) => {
	test.setTimeout(60_000);
	await openPixiSmokeTest(page);

	let firstStackId: string | null = null;
	await expect
		.poll(
			async () => {
				const state = await pixiState(page);
				firstStackId = state.visibleStackIds[0] ?? null;
				return state.visibleStackIds.length;
			},
			{ timeout: 20_000 }
		)
		.toBe(1);

	expect(firstStackId).toBeTruthy();
	await pixiClick(page, firstStackId!);
	await page.keyboard.press('d');

	let handCardId: string | null = null;
	await expect
		.poll(
			async () => {
				const state = await pixiState(page);
				handCardId = state.handCardIds[0] ?? null;
				return {
					visibleStacks: state.visibleStackIds.length,
					visibleBoardCards: state.visibleBoardCardIds.length,
					handCards: state.handCardIds.length
				};
			},
			{ timeout: 20_000 }
		)
		.toEqual({
			visibleStacks: 0,
			visibleBoardCards: 1,
			handCards: 1
		});

	expect(handCardId).toBeTruthy();
	await pixiDragTo(page, handCardId!, { x: 640, y: 220 });

	await expect
		.poll(
			async () => {
				const state = await pixiState(page);
				return {
					playedCardIsVisible: state.visibleBoardCardIds.includes(handCardId!),
					handCardIds: state.handCardIds
				};
			},
			{ timeout: 20_000 }
		)
		.toEqual({
			playedCardIsVisible: true,
			handCardIds: []
		});

	await pixiClick(page, handCardId!);

	await expect
		.poll(
			async () => {
				const state = await pixiState(page);
				return {
					playedCardIsVisible: state.visibleBoardCardIds.includes(handCardId!),
					handCardIds: state.handCardIds
				};
			},
			{ timeout: 20_000 }
		)
		.toEqual({
			playedCardIsVisible: true,
			handCardIds: []
		});
});

test('playtest invite imports the project and opens playable cards', async ({ page, browser }) => {
	test.setTimeout(90_000);

	await signUp(page);
	await seedPixiProject(page, 'pixi-play-smoke');

	const playtestPassword = 'playtest-e2e-password';
	const inviteUrl = await startPlaytestAndGetInvite(page, 'pixi-play-smoke', playtestPassword);

	await page.evaluate(() => localStorage.setItem('storage-preference', 'directory'));
	await unlockPlaytestInvite(page, inviteUrl, playtestPassword);
	const roomPassword = 'correct-horse-battery-staple';
	const roomUrl = await createPlaytestRoom(page, inviteUrl, 'Smoke room', roomPassword);
	// A second tab with the host's user ID takes over the host's seat.
	const guest = await browser.newPage({ baseURL: test.info().project.use.baseURL });
	try {
		await signUp(guest);
		await unlockPlaytestInvite(guest, inviteUrl, playtestPassword);
		await joinPlaytestRoom(guest, inviteUrl, 'Smoke room', roomPassword);
		await guest.getByRole('button', { name: 'Ready' }).click();
		await readyAndWaitForPixi(page);
	} finally {
		await guest.close();
	}
	await page.goto(roomUrl);
	await waitForPixi(page);
	await expect(page.locator('[data-sidebar="sidebar"]')).toHaveCount(0);
	await expect
		.poll(() => page.evaluate(() => localStorage.getItem('storage-preference')))
		.toBe('directory');

	let firstStackId: string | null = null;
	await expect
		.poll(
			async () => {
				const state = await pixiState(page);
				firstStackId = state.visibleStackIds[0] ?? null;
				return state.visibleStackIds.length;
			},
			{ timeout: 20_000 }
		)
		.toBe(1);

	expect(firstStackId).toBeTruthy();
	await pixiClick(page, firstStackId!);
	await page.keyboard.press('d');

	let handCardId: string | null = null;
	await expect
		.poll(
			async () => {
				const state = await pixiState(page);
				handCardId = state.handCardIds[0] ?? null;
				return {
					visibleStacks: state.visibleStackIds.length,
					visibleBoardCards: state.visibleBoardCardIds.length,
					handCards: state.handCardIds.length
				};
			},
			{ timeout: 20_000 }
		)
		.toEqual({
			visibleStacks: 0,
			visibleBoardCards: 1,
			handCards: 1
		});

	expect(handCardId).toBeTruthy();
	await pixiDragTo(page, handCardId!, { x: 640, y: 220 });

	await expect
		.poll(
			async () => {
				const state = await pixiState(page);
				return {
					playedCardIsVisible: state.visibleBoardCardIds.includes(handCardId!),
					handCardIds: state.handCardIds
				};
			},
			{ timeout: 20_000 }
		)
		.toEqual({
			playedCardIsVisible: true,
			handCardIds: []
		});

	await page.goto(appPath('/games'));
	await expect(page.getByRole('main').getByText('pixi-play-smoke')).toBeVisible();
	await expect(page.getByRole('main').getByText(/-playtest-[0-9a-f]{8}/)).toHaveCount(0);
});

test('playtest room list hides full lobbies based on game player limits', async ({
	page,
	browser
}) => {
	test.setTimeout(150_000);
	const secondContext = await browser.newContext({
		baseURL: test.info().project.use.baseURL as string | undefined
	});
	const thirdContext = await browser.newContext({
		baseURL: test.info().project.use.baseURL as string | undefined
	});
	const secondPage = await secondContext.newPage();
	const thirdPage = await thirdContext.newPage();

	try {
		await signUp(page);
		await seedPixiProject(page, 'pixi-play-smoke');
		await setProjectPlayerLimits(page, 'pixi-play-smoke', 2, 2);

		const inviteUrl = await startPlaytestAndGetInvite(page, 'pixi-play-smoke');

		await createPlaytestRoom(page, inviteUrl, 'Two seats');
		await openAnonymousPlaytestInvite(secondPage, inviteUrl);
		await joinPlaytestRoom(secondPage, inviteUrl, 'Two seats');

		await openAnonymousPlaytestInvite(thirdPage, inviteUrl);
		await expect(thirdPage.getByRole('button', { name: /Two seats/ })).toHaveCount(0);

		await page.getByRole('button', { name: 'Ready' }).click();
		await readyAndWaitForPixi(secondPage);
		await waitForPixi(page);
	} finally {
		await secondContext.close();
		await thirdContext.close();
	}
});

test('playtest room lets known players rejoin after start but rejects new players', async ({
	page,
	browser
}) => {
	test.setTimeout(150_000);
	const unknownContext = await browser.newContext({
		baseURL: test.info().project.use.baseURL as string | undefined
	});
	const unknownPage = await unknownContext.newPage();

	try {
		await signUp(page);
		await seedPixiProject(page, 'pixi-play-smoke');

		const inviteUrl = await startPlaytestAndGetInvite(page, 'pixi-play-smoke');
		const roomUrl = await createPlaytestRoom(page, inviteUrl, 'Rejoin room');
		await page.emulateMedia({ reducedMotion: 'reduce' });
		await readyAndWaitForPixi(page);
		await expect.poll(async () => (await pixiState(page)).visibleStackIds).toHaveLength(1);
		const [deck] = (await pixiState(page)).visibleStackIds;
		await pixiClick(page, deck);
		await page.keyboard.press('d');
		await expect.poll(async () => (await pixiState(page)).handCardIds).toHaveLength(1);
		const [drawn] = (await pixiState(page)).handCardIds;

		await page.evaluate(() => sessionStorage.clear());
		await page.goto(appPath('/games'));
		await expect(page.getByRole('main').getByText('pixi-play-smoke')).toBeVisible();

		await page.goto(roomUrl);
		await waitForPixi(page);
		await expect(page.getByRole('alert')).toHaveCount(0);
		await expect.poll(async () => (await pixiState(page)).handCardIds).toEqual([drawn]);
		await pixiDragTo(page, drawn, { x: 640, y: 220 });
		await expect.poll(async () => (await pixiState(page)).visibleBoardCardIds).toContain(drawn);

		await openAnonymousPlaytestInvite(unknownPage, inviteUrl, 'Late Playtester');
		await unknownPage.goto(roomUrl);
		await expect(unknownPage.getByRole('alert')).toContainText('Playtest already started');
	} finally {
		await unknownContext.close();
	}
});

test('Code Flow preserves handwritten rules when editing and reopening game.ts', async ({
	page
}) => {
	test.setTimeout(90_000);
	await seedPixiProject(page, 'pixi-play-smoke');
	const path = '/pixi-play-smoke/game.ts';
	const implementation = `function initialState() { return { score: 17 }; }`;
	await writeOpfsText(
		page,
		path,
		`${implementation}
export const game = {
  setup: initialState,
  phases: { round: { start: true, turn: {}, moves: {} } }
};`
	);
	await page.goto('/app/games/pixi-play-smoke/code-flow');
	const setup = page.getByRole('button', { name: /Game setup/ });
	await setup.click({ timeout: 25_000 });
	await page.getByRole('textbox', { name: 'Game setup' }).fill('Give each player a head start.');
	await page.getByRole('button', { name: 'Save rule' }).click();
	await expect(setup).toContainText('Needs review');
	await page.getByRole('button', { name: /Open round/i }).click();
	await page.getByRole('button', { name: 'New move' }).click();
	await page.getByRole('textbox', { name: 'Name' }).fill('collect');
	await page.getByRole('dialog').getByRole('button', { name: 'Add move' }).click();
	await expect(page.getByRole('textbox', { name: 'Label', exact: true })).toHaveValue('collect');
	await page.getByRole('button', { name: 'Undo', exact: true }).click();
	await page.getByRole('button', { name: 'Redo', exact: true }).click();
	await expect.poll(() => readOpfsText(page, path)).toContain('collect');
	const saved = await readOpfsText(page, path);
	expect(saved).toContain(implementation);
	expect(saved).toContain('setup: initialState');
	expect(saved).toContain('Unimplemented move');
	await page.reload();
	await expect(setup).toContainText('Give each player a head start.', { timeout: 20_000 });
	await page.getByRole('button', { name: 'Check game' }).click();
	await expect(page.getByRole('button', { name: /collect.*Needs implementation/i })).toBeVisible();
	await page.getByRole('button', { name: 'Game source' }).click();
	await page
		.getByRole('textbox', { name: 'game.ts' })
		.fill(
			saved.replace(
				"() => { throw new Error('Unimplemented move'); }",
				'({ G }: { G: ReturnType<typeof initialState> }) => { G.score += 2; }'
			)
		);
	await page.getByRole('button', { name: 'Apply source' }).click();
	await page.getByRole('button', { name: 'Preview', exact: true }).click();
	const preview = page.getByRole('dialog');
	await expect(preview).toContainText('"score": 17', { timeout: 15_000 });
	await preview.getByRole('button', { name: 'collect' }).click();
	await expect(preview).toContainText('"score": 19');
});

// Observe the actual Pixi layer; checking just the decoded destination misses
// interrupted flights, duplicate playback and whole-canvas replacements.
async function observeFlights(page: Page) {
	return page.evaluateHandle(() => {
		const { app } = (
			window as Window & { __PIXI_DEVTOOLS__: { app: import('pixi.js').Application } }
		).__PIXI_DEVTOOLS__;
		const layer = app.stage.getChildByLabel('Card flights')!;
		const events: string[] = [];
		const seat = () =>
			document.querySelector<HTMLSelectElement>('[aria-label="Playing as"]')?.value;
		layer.on('childAdded', () => events.push(`start:${seat()}`));
		layer.on('childRemoved', () => events.push(`end:${seat()}`));
		return { canvas: app.canvas, events };
	});
}

test('Crazy Eights preserves private hands and animates unseen draws in order', async ({
	page
}) => {
	test.setTimeout(90_000);
	await seedPixiProject(page, 'crazy-eights');
	await page.goto('/app/games/crazy-eights/code-flow?e2e=1');
	await page.getByRole('button', { name: 'Check game' }).click({ timeout: 25_000 });
	await expect(page.getByText('Game file checks passed.')).toBeVisible({ timeout: 15_000 });
	await page.getByRole('link', { name: 'Play game' }).click();
	await expect(page.getByLabel('Game status')).toContainText('Match', { timeout: 30_000 });
	const first = await pixiState(page);
	expect(first.handCardIds).toHaveLength(5);
	const top = first.visibleBoardCardIds.find((id) => first.cardFaces[id].isFaceUp);
	expect(top).toBeTruthy();
	await page.getByLabel('Seat mode').selectOption('manual');
	await page.getByLabel('Playing as').selectOption('1');
	await expect(page.getByLabel('Game status')).toContainText('Waiting');
	const second = await pixiState(page);
	expect(second.handCardIds).toHaveLength(5);
	expect(second.handCardIds.some((id) => first.handCardIds.includes(id))).toBe(false);
	expect(second.visibleBoardCardIds).toContain(top);
	await page.getByLabel('Playing as').selectOption('0');
	await page.getByRole('button', { name: 'Draw a card' }).click();
	await expect.poll(async () => (await pixiState(page)).handCardIds.length).toBe(6);
	await expect(page.getByLabel('Game status')).toContainText('Waiting');
	await page.getByLabel('Seat mode').selectOption('auto');
	await expect(page.getByLabel('Playing as')).toHaveValue('1');
	await expect(page.getByLabel('Game status')).toContainText('Match');
	expect((await pixiState(page)).handCardIds).toEqual(second.handCardIds);
	await page.getByLabel('Players on restart').selectOption('4');
	await page.getByRole('button', { name: 'Restart', exact: true }).click();
	await expect(page.getByLabel('Playing as').locator('option')).toHaveCount(4, { timeout: 15_000 });
	await expect(page.getByRole('button', { name: 'Draw a card' })).toBeEnabled();
	const flights = await observeFlights(page);
	await page.getByRole('button', { name: 'Rotate camera right' }).click();
	await expect.poll(async () => (await pixiState(page)).cameraRotation).toBe(90);
	await page.getByRole('button', { name: 'Draw a card' }).click();
	await expect(page.getByLabel('Playing as')).toHaveValue('1');
	await expect(page.getByLabel('Seat mode')).toBeEnabled();
	expect(await flights.evaluate(({ events }) => events.length)).toBeGreaterThan(0);
	expect(
		await flights.evaluate(({ events }) => events.every((event) => event.endsWith(':0')))
	).toBe(true);
	expect(await flights.evaluate(({ canvas }) => canvas === document.querySelector('canvas'))).toBe(
		true
	);
	expect((await pixiState(page)).cameraRotation).toBe(90);
	await expect.poll(async () => (await pixiState(page)).handCardIds.length).toBe(5);

	// Seat 3 hasn't seen any of the three draws. Each anonymous back must
	// arrive at its player's marker before the next patch is presented.
	await page.getByLabel('Seat mode').selectOption('private');
	for (const seat of ['2', '3']) {
		await page.getByRole('button', { name: 'Draw a card' }).click();
		await expect(page.getByRole('button', { name: 'Show my hand' })).toBeVisible();
		await flights.evaluate(({ events }) => events.splice(0));
		await page.getByRole('button', { name: 'Show my hand' }).click();
		await expect(page.getByLabel('Playing as')).toHaveValue(seat);
		await expect(page.getByLabel('Seat mode')).toBeEnabled();
		expect(await flights.evaluate(({ events }) => events)).toEqual(
			Array.from({ length: Number(seat) }, () => [`start:${seat}`, `end:${seat}`]).flat()
		);
		expect((await pixiState(page)).handCardIds).toHaveLength(5);
	}
	await page.emulateMedia({ reducedMotion: 'reduce' });
	await flights.evaluate(({ events }) => events.splice(0));
	await page.getByRole('button', { name: 'Draw a card' }).click();
	await expect(page.getByRole('button', { name: 'Show my hand' })).toBeVisible();
	await page.getByRole('button', { name: 'Show my hand' }).click();
	await expect(page.getByLabel('Playing as')).toHaveValue('0');
	await expect(page.getByLabel('Seat mode')).toBeEnabled();
	expect(await flights.evaluate(({ events }) => events)).toEqual([]);
	expect((await pixiState(page)).handCardIds).toHaveLength(6);
});

test('local rules render authored text literally and accept new choices after rejection', async ({
	page
}) => {
	test.setTimeout(60_000);
	await seedPixiProject(page, 'crazy-eights');
	const label = '<img src=x onerror="alert(1)">';
	const status = '<b>Score</b>';
	await writeOpfsText(
		page,
		'/crazy-eights/game.ts',
		`import { INVALID_MOVE } from 'boardgame.io/core';
		export const game = {
			setup: (_, table) => ({ table, score: 0 }),
			playerView: ({ G }) => ({ status: '${status} ' + G.score }),
			moves: {
				invalid: { metadata: { label: '${label}' }, enumerate: () => [[]], move: () => INVALID_MOVE },
				score: {
					enumerate: () => [[]],
					move: ({ G }) => {
						// A spurious reply from authored worker code must not settle this move.
						postMessage({ rejected: { revision: G.score, id: '0'.repeat(32), code: 'expired' } });
						G.score++;
					}
				}
			}
		};`
	);
	await page.goto('/app/games/crazy-eights/play?rules=1&e2e=1');
	const view = page.getByLabel('Game status');
	await expect(view).toHaveText(`${status} 0`, { timeout: 30_000 });
	await page.getByRole('button', { name: label, exact: true }).click();
	await expect(page.getByLabel('Move status')).toContainText('expired');
	await expect(view).toHaveText(`${status} 0`);
	for (const score of [1, 2]) {
		await page.getByRole('button', { name: 'score', exact: true }).click();
		await expect(view).toHaveText(`${status} ${score}`);
	}
});

test('local rules table passes the packet privately and resumes after editing', async ({
	page
}) => {
	test.setTimeout(120_000);
	await seedPixiProject(page, 'western-cards');
	await page.goto('/app/games/western-cards/code-flow?e2e=1');
	await page.getByRole('link', { name: 'Play game' }).click({ timeout: 30_000 });
	await expect(page.getByLabel('Game status')).toContainText('Choose a card', { timeout: 30_000 });
	const seat = page.getByLabel('Playing as');
	const first = await seat.inputValue();
	const row = first === '0' ? '6e3c4115-3758-4a4b-a775-4a90e68172bb' : 'svg_22';
	const hand = (await pixiState(page)).handCardIds;
	expect(hand).toHaveLength(3);
	await page.getByLabel('Seat mode').selectOption('private');
	const flights = await observeFlights(page);
	await pixiDragTo(page, hand[0], await pixiSlotPoint(page, row, 1));
	await expect(page.getByRole('button', { name: 'Show my hand' })).toBeVisible();
	await expect(page.getByRole('status', { name: 'Game status' })).toBeHidden();
	expect(await flights.evaluate(({ events }) => events.splice(0))).toContain(`end:${first}`);
	await page.getByRole('button', { name: 'Show my hand' }).click();
	await expect(seat).not.toHaveValue(first);
	await expect(page.getByLabel('Seat mode')).toBeEnabled();
	const incoming = await seat.inputValue();
	expect(await flights.evaluate(({ events }) => events)).toEqual([
		`start:${incoming}`,
		`end:${incoming}`
	]);
	expect(await flights.evaluate(({ canvas }) => canvas === document.querySelector('canvas'))).toBe(
		true
	);
	expect((await pixiState(page)).cardFaces[hand[0]].isFaceUp).toBe(false);
	await expect.poll(async () => (await pixiState(page)).handCardIds.length).toBe(2);
	const next = (await pixiState(page)).handCardIds;
	await page.getByRole('link', { name: 'Freeform' }).click();
	await expect(page.getByRole('heading', { name: 'Freeform' })).toBeVisible();
	await page.getByRole('link', { name: 'Resume game' }).click();
	await expect(page.getByLabel('Game status')).toContainText('Choose a card');
	expect((await pixiState(page)).handCardIds).toEqual(next);
	await page.getByRole('link', { name: 'Edit rules' }).click();
	await page.getByRole('button', { name: 'Game source' }).click();
	const source = page.getByRole('dialog').locator('textarea');
	await source.fill(
		(await source.inputValue()).replace('Choose a card for your tableau', 'Choose a new card')
	);
	await page.getByRole('button', { name: 'Apply source' }).click();
	await page.getByRole('link', { name: 'Resume game' }).click();
	await page.getByRole('button', { name: 'Continue game' }).click();
	await expect(page.getByLabel('Game status')).toContainText('Choose a card');
	expect((await pixiState(page)).handCardIds).toEqual(next);
	await page.getByRole('button', { name: 'Restart', exact: true }).click();
	await expect(page.getByLabel('Game status')).toContainText('Choose a new card', {
		timeout: 30_000
	});
	await page.getByRole('link', { name: 'End game' }).click();
	await expect(page.getByRole('link', { name: 'Play game' })).toBeVisible();
});

test('local Western Cards replays public bomb placements but not private inspections', async ({
	page
}) => {
	test.setTimeout(90_000);
	await seedPixiProject(page, 'western-cards');
	await page.goto('/app/games/western-cards/play?rules=1&e2e=1');
	const mode = page.getByLabel('Seat mode');
	const ready = page.getByRole('button', { name: 'Show my hand' });
	await expect(page.getByLabel('Game status')).toContainText('Choose a card', { timeout: 30_000 });
	await mode.selectOption('private');
	const rows = ['6e3c4115-3758-4a4b-a775-4a90e68172bb', 'svg_22'];
	const bombs: string[] = [];
	for (let turn = 0; turn < 8; turn++) {
		const seat = await page.getByLabel('Playing as').inputValue();
		const card = (await pixiState(page)).handCardIds[0];
		if (turn >= 6) bombs.push(card);
		await pixiDragTo(page, card, await pixiSlotPoint(page, rows[Number(seat)], 1));
		if (turn < 7) {
			await expect(ready).toBeVisible();
			await ready.click();
		}
		await expect(mode).toBeEnabled();
		const state = await pixiState(page);
		expect(state.visibleBoardCardIds).toHaveLength(turn + 1);
		for (const bomb of bombs) expect(state.cardFaces[bomb].isFaceUp).toBe(true);
	}
	await page.getByRole('button', { name: 'Look at my cards' }).click();
	await page.getByRole('button', { name: 'Hide my cards' }).click();
	await expect(ready).toBeVisible();
	const flights = await observeFlights(page);
	await ready.click();
	await expect(mode).toBeEnabled();
	const state = await pixiState(page);
	expect(state.visibleBoardCardIds.filter((id) => state.cardFaces[id].isFaceUp).sort()).toEqual(
		[...bombs].sort()
	);
	// One bomb and the two cards it displaced. No flips during the other
	// player's look/hide moves.
	expect(
		await flights.evaluate(({ events }) => events.filter((event) => event.startsWith('start:')))
	).toHaveLength(3);
	await page.getByRole('button', { name: 'Look at my cards' }).click();
	await page.getByRole('button', { name: 'Hide my cards' }).click();
	await expect(ready).toBeVisible();
	await ready.click();
	await expect(mode).toBeEnabled();
	const shootout = await pixiState(page);
	for (const bomb of bombs) expect(shootout.cardFaces[bomb].isFaceUp).toBe(false);
	await pixiClick(page, bombs[0]);
	await expect(page.getByLabel('Game status')).toContainText('You lose');
	const seat = page.getByLabel('Playing as');
	await seat.selectOption((await seat.inputValue()) === '0' ? '1' : '0');
	await ready.click();
	await expect(page.getByLabel('Game status')).toContainText('You win');
	await expect(mode).toBeEnabled();
	expect((await pixiState(page)).cardFaces[bombs[0]].isFaceUp).toBe(true);
});

test('Code Flow checks and previews Western Cards through a shootout', async ({ page }) => {
	test.setTimeout(120_000);
	await seedPixiProject(page, 'western-cards');
	await page.goto('/app/games/western-cards');
	await page.getByRole('link', { name: 'Code Flow' }).click({ timeout: 25_000 });
	await expect(page.getByRole('button', { name: 'Open Draft cards' })).toBeVisible({
		timeout: 25_000
	});
	await page.getByRole('button', { name: 'Setup references' }).click();
	await expect(page.getByText('setup.drawPile')).toBeVisible();
	await page.getByRole('button', { name: 'Check game' }).click();
	await expect(page.getByText('Game file checks passed.')).toBeVisible({ timeout: 15_000 });
	await page.getByRole('button', { name: 'Preview', exact: true }).click();
	await page.getByRole('button', { name: /Show seat/ }).click({ timeout: 20_000 });
	const picks = page.getByRole('button', { name: /Take a card/ });
	await expect(picks).toHaveCount(3);
	await picks.first().click();
	await page.getByRole('button', { name: /Show seat/ }).click();
	await expect(picks).toHaveCount(2);
	const handoff = page.getByRole('button', { name: /Show seat/ });
	for (let i = 1; i < 6; i++) {
		await picks.first().click();
		if (i < 5) await handoff.click();
	}
	const bomb = page.getByRole('button', { name: /Place bomb.*Position 1/ });
	await expect(bomb.or(handoff)).toBeVisible();
	if (await handoff.isVisible()) await handoff.click();
	await bomb.click();
	await handoff.click();
	await bomb.click();
	const look = page.getByRole('button', { name: 'Look at my cards' });
	for (let i = 0; i < 2; i++) {
		await expect(look.or(handoff)).toBeVisible();
		if (await handoff.isVisible()) await handoff.click();
		await look.click();
		await expect(page.getByRole('dialog')).toContainText('BOMB');
		await page.getByRole('button', { name: 'Hide my cards' }).click();
	}
	const shot = page.getByRole('button', { name: /Shoot.*Position 1/ });
	await expect(shot.or(handoff)).toBeVisible();
	if (await handoff.isVisible()) await handoff.click();
	await shot.click();
	await expect(page.getByRole('heading', { name: 'Game over' })).toBeVisible();
	await page.keyboard.press('Escape');
	await page.getByRole('button', { name: 'Game source' }).click();
	const editor = page.getByRole('textbox', { name: 'game.ts' });
	await editor.fill((await editor.inputValue()).replace('setup.drawPile', 'setup.unknownPile'));
	await page.getByRole('button', { name: 'Apply source' }).click();
	await page.getByRole('button', { name: 'Check game' }).click();
	await expect(page.getByText(/TS2339.*unknownPile/)).toBeVisible();
});

test('Western retaliations pass control back and forth without spending a normal shot', async ({
	page
}) => {
	test.setTimeout(90_000);
	await seedPixiProject(page, 'western-cards');
	const path = '/western-cards/components/western/data.csv';
	const csv = await readOpfsText(page, path);
	// All targets fire back. A single die definition forces a reshuffle mid-chain.
	await writeOpfsText(
		page,
		path,
		csv.replace(
			/dice_(\d)\.png,,(Peek|Switch|Shoot|DIE),/g,
			(_, value, effect) => `dice_1.png,,${effect === 'DIE' && value === '1' ? 'DIE' : 'Shoot'},`
		)
	);
	await page.goto('/app/games/western-cards/code-flow');
	await page.getByRole('button', { name: 'Preview', exact: true }).click({ timeout: 25_000 });
	const dialog = page.getByRole('dialog');
	const button = (name: string | RegExp) => dialog.getByRole('button', { name });
	await button(/Show seat/).click({ timeout: 20_000 });
	await dialog.getByLabel('Hide between seats').click();
	for (let i = 0; i < 6; i++)
		await button(/Take a card/)
			.first()
			.click();
	for (let i = 0; i < 2; i++) await button(/Place bomb.*Position 4/).click();
	for (let i = 0; i < 2; i++) {
		await button('Look at my cards').click();
		await button('Hide my cards').click();
	}
	await button(/Shoot.*Position 1/).click();
	await expect(dialog).toContainText('Shots: 0/3');
	await button(/Fire back.*Position 1/).click();
	await expect(dialog).toContainText('Shots: 1/3');
	await button(/Fire back.*Position 2/).click();
	await expect(dialog).toContainText('Shots: 0/3');
	await expect(dialog).toContainText('Trophies: 1');
	await button(/Fire back.*Position 4/).click();
	await expect(dialog).toContainText('Game over');
});

for (const effect of ['Peek', 'Switch']) {
	test(`Western shootout resolves ${effect} on the table and awards the shooter a trophy`, async ({
		page,
		browser
	}) => {
		test.skip(!hostedRules, 'Requires the hosted rules broker');
		// Two software-rendered tables play through the draft and shootout.
		test.setTimeout(330_000);
		const guest = await browser.newPage({ baseURL: test.info().project.use.baseURL });
		try {
			await signUp(page);
			await seedPixiProject(page, 'western-cards');
			// Control the deck, not the shuffle, so every shot at a normal card hits.
			const path = '/western-cards/components/western/data.csv';
			const csv = await readOpfsText(page, path);
			await writeOpfsText(
				page,
				path,
				csv.replace(
					/dice_\d\.png,,(Peek|Switch|Shoot|DIE),/g,
					(_, kind) => `dice_1.png,,${kind === 'DIE' ? 'DIE' : effect},`
				)
			);
			const invite = await startPlaytestAndGetInvite(page, 'western-cards', '', 'western-cards');
			await createPlaytestRoom(page, invite, 'Shootout');
			await openAnonymousPlaytestInvite(guest, invite);
			await joinPlaytestRoom(guest, invite, 'Shootout');
			for (const seat of [page, guest]) await seat.getByRole('button', { name: 'Ready' }).click();
			for (const seat of [page, guest]) await expect(seat.getByLabel('Game status')).toBeVisible();
			const first = (await pixiState(page)).handCardIds.length ? page : guest;
			const second = first === page ? guest : page;
			const row = (seat: Page) =>
				seat === page ? '6e3c4115-3758-4a4b-a775-4a90e68172bb' : 'svg_22';
			const select = async (viewer: Page, owner: Page, position: number) => {
				const state = await pixiState(viewer);
				const card = state.visibleBoardCardIds.find(
					(id) => state.parentIds[id] === `${row(owner)}:cell:${position - 1}`
				);
				await pixiClick(viewer, card!);
			};
			for (let i = 0; i < 6; i++) {
				const actor = i % 2 ? second : first;
				const card = await waitForHandCard(actor, 3 - (i % 2));
				await pixiDragTo(actor, card, await pixiSlotPoint(actor, row(actor), 1));
			}
			const bombPosition = effect === 'Switch' ? 2 : 4;
			for (const [actor, observer, position] of [
				[first, second, bombPosition],
				[second, first, 4]
			] as const) {
				const bomb = await waitForHandCard(actor, 1);
				const target = await pixiSlotPoint(actor, row(actor), position - 1);
				if (actor === first) {
					await pixiDragTo(actor, bomb, target);
				} else {
					await pixiClick(actor, bomb);
					await actor.locator('canvas').click({ position: target });
				}
				await expect
					.poll(async () => {
						const state = await pixiState(observer);
						return state.visibleBoardCardIds
							.filter(
								(id) => state.cardFaces[id].isFaceUp && state.parentIds[id].startsWith(row(actor))
							)
							.map((id) => state.parentIds[id]);
					})
					.toEqual([`${row(actor)}:cell:${position - 1}`]);
			}
			// Both players can inspect independently, even if the other player's
			// update arrives between their click and their own acknowledgement.
			await Promise.all(
				[first, second].map((actor) =>
					actor.getByRole('button', { name: 'Look at my cards' }).click()
				)
			);
			const hide = (actor: Page) => actor.getByRole('button', { name: 'Hide my cards' });
			for (const actor of [first, second]) await expect(hide(actor)).toBeEnabled();
			if (effect === 'Peek') {
				await first.context().setOffline(true);
				await expect(first.getByLabel('Move status')).toContainText('Reconnecting');
				await expect(hide(first)).toBeDisabled();
				await hide(second).click();
				await expect(second.getByLabel('Game status')).toContainText('Waiting');
				await first.context().setOffline(false);
				await expect(hide(first)).toBeEnabled();
				await hide(first).click();
			} else {
				await Promise.all([hide(first).click(), hide(second).click()]);
			}
			await expect(second.getByRole('button', { name: 'Shoot · Position 1' })).toBeVisible();
			for (const viewer of [first, second]) {
				await expect
					.poll(async () => {
						const state = await pixiState(viewer);
						return state.visibleBoardCardIds.filter(
							(id) => state.parentIds[id].includes(':cell:') && !state.cardFaces[id].isFaceUp
						).length;
					})
					.toBe(8);
			}
			await select(second, first, 1);
			if (effect === 'Switch') {
				await expect(first.getByLabel('Game status')).toContainText('Choose your card');
				await select(first, first, bombPosition);
				await expect(first.getByRole('button', { name: 'Cancel selection' })).toBeVisible();
				await select(first, second, 2);
				await expect(second.getByLabel('Game status')).toContainText('Trophies: 1');
				await first.getByRole('button', { name: 'Shoot · Position 2' }).click();
				await expect(second.getByLabel('Game status')).toContainText('You win');
				await expect(first.getByLabel('Game status')).toContainText('You lose');
				return;
			}
			const faces = async (seat: Page) => {
				const state = await pixiState(seat);
				return state.visibleBoardCardIds.filter((id) => state.cardFaces[id].frontRenderable).length;
			};
			await first.getByRole('button', { name: 'Peek · Position 4' }).click();
			await expect.poll(() => faces(first)).toBe(2);
			await expect.poll(() => faces(second)).toBe(1);
			await first.getByRole('button', { name: 'Hide peek' }).click();
			await expect(second.getByLabel('Game status')).toContainText('Trophies: 1');
			for (const [i, position] of [1, 2, 2, 3, 3].entries()) {
				const [shooter, target] = i % 2 ? [second, first] : [first, second];
				await shooter.getByRole('button', { name: `Shoot · Position ${position}` }).click();
				await target.getByRole('button', { name: 'Peek · Position 4' }).click();
				await target.getByRole('button', { name: 'Hide peek' }).click();
			}
			await expect(second.getByLabel('Game status')).toContainText('Round 2');
			await second.getByRole('button', { name: 'Explode' }).click();
			await expect(second.getByLabel('Game status')).toContainText('You win');
			await expect(first.getByLabel('Game status')).toContainText('You lose');
		} finally {
			await guest.close();
		}
	});
}

test('Western Cards rules draft passes the packet and permits one private inspection', async ({
	page,
	browser
}) => {
	test.skip(!hostedRules, 'Requires the hosted rules broker');
	test.setTimeout(330_000);
	const guest = await browser.newPage({ baseURL: test.info().project.use.baseURL });
	try {
		await signUp(page);
		await seedPixiProject(page, 'western-cards');
		// Seat ownership follows authored variables, even when document order
		// and the discard ID differ from the trusted game project's defaults.
		const path = '/western-cards/setup/table.svg';
		const svg = await readOpfsText(page, path);
		await writeOpfsText(
			page,
			path,
			svg
				.replace(
					/data-variable="tableau([12])"/g,
					(_, seat) => `data-variable="tableau${3 - Number(seat)}"`
				)
				.replace('id="western-discard"', 'id="custom-discard"')
		);
		const invite = await startPlaytestAndGetInvite(page, 'western-cards', '', 'western-draft');
		await createPlaytestRoom(page, invite, 'Draft table');
		await openAnonymousPlaytestInvite(guest, invite);
		await joinPlaytestRoom(guest, invite, 'Draft table');
		for (const seat of [page, guest]) await seat.getByRole('button', { name: 'Ready' }).click();
		for (const seat of [page, guest]) await expect(seat.getByLabel('Game status')).toBeVisible();
		const first = (await pixiState(page)).handCardIds.length ? page : guest;
		const second = first === page ? guest : page;
		const rows = ['svg_22', '6e3c4115-3758-4a4b-a775-4a90e68172bb'];
		const revealed = async (seat: Page) => {
			const state = await pixiState(seat);
			return state.visibleBoardCardIds
				.filter((id) => state.cardFaces[id].frontRenderable)
				.sort((a, b) => state.parentIds[a].localeCompare(state.parentIds[b]))
				.map((id) => state.cardFaces[id].frontSource);
		};
		const picked = new Map([
			[first, [] as string[]],
			[second, [] as string[]]
		]);
		for (let i = 0; i < 8; i++) {
			const [actor, waiting] = i % 2 === 0 ? [first, second] : [second, first];
			const card = await waitForHandCard(actor, 3 - (i % 2));
			expect((await pixiState(waiting)).handCardIds).toEqual([]);
			await expect
				.poll(async () => Boolean((await pixiState(actor)).cardFaces[card]?.frontSource))
				.toBe(true);
			picked.get(actor)!.push((await pixiState(actor)).cardFaces[card].frontSource!);
			const target = await pixiSlotPoint(actor, rows[actor === page ? 0 : 1], 1);
			if (i === 0) {
				await pixiDragTo(actor, card, await pixiSlotPoint(actor, rows[actor === page ? 1 : 0], 1));
				expect((await pixiState(actor)).handCardIds).toHaveLength(3);
			}
			if (i % 2 === 0) {
				await pixiDragTo(actor, card, target);
			} else {
				await pixiClick(actor, card);
				await actor.locator('canvas').click({ position: target });
			}
			for (const seat of [actor, waiting]) {
				await expect
					.poll(async () => {
						const state = await pixiState(seat);
						return state.visibleBoardCardIds.filter(
							(id) => state.cardFaces[id].backRenderable && state.texturedIds.includes(id)
						).length;
					})
					.toBe(i + 1);
			}
		}
		for (const seat of [first, second]) {
			const stacks = (await pixiState(seat)).stackComponentIds;
			expect(stacks['custom-discard']).toHaveLength(4);
			expect(stacks['a9f2faa1-b308-4cea-9e48-20c1de3215aa']).toHaveLength(13);
			await seat.getByRole('button', { name: 'Look at my cards' }).click();
			await expect.poll(() => revealed(seat)).toEqual(picked.get(seat));
			if (seat === first) {
				expect(await revealed(second)).toEqual([]);
				await first.reload();
				await expect.poll(() => revealed(first)).toEqual(picked.get(first));
			}
		}
		for (const seat of [first, second]) {
			await expect.poll(() => revealed(seat)).toEqual(picked.get(seat));
			await seat.getByRole('button', { name: 'Hide my cards' }).click();
			await expect.poll(() => revealed(seat)).toEqual([]);
			if (seat === first) {
				await seat.reload();
				await expect(seat.getByLabel('Game status')).toContainText('Waiting');
				await expect(seat.getByRole('button', { name: 'Look at my cards' })).toHaveCount(0);
			}
		}
		for (const seat of [page, guest])
			await expect(seat.getByLabel('Game status')).toContainText('Draft complete');
	} finally {
		await guest.close();
	}
});

test('draft rooms reject foreign choices, duplicate picks and freeform initialization', async ({
	page,
	browser
}) => {
	test.skip(!hostedRules, 'Requires the hosted rules broker');
	test.setTimeout(270_000);
	const guest = await browser.newPage({ baseURL: test.info().project.use.baseURL });
	await signUp(page);
	await seedPixiProject(page, 'western-cards');
	const publication = page.waitForResponse(
		async (response) =>
			/\/api\/playtests\/rules\/[a-f0-9-]+$/.test(response.url()) &&
			response.ok() &&
			(await response.json()).state === 'ready',
		{ timeout: 200_000 }
	);
	const invite = await startPlaytestAndGetInvite(page, 'western-cards', '', 'western-draft');
	const { privateRoomId, playtestId } = await (await publication).json();
	const lobby = guest.waitForRequest(/\/matchmake\/joinOrCreate\/lobby/);
	await openAnonymousPlaytestInvite(guest, invite);
	const endpoint = new URL((await lobby).url()).origin;
	async function clientFor(p: Page) {
		const response = await p.request.post(appPath('/api/game-ticket'), { data: { privateRoomId } });
		await expect(response).toBeOK();
		const client = new Client(endpoint);
		client.auth.token = (await response.json()).ticket;
		return client;
	}
	const host = await (
		await clientFor(page)
	).create<BoardGameRoomState>('private_room', {
		privateRoomId,
		playtestId,
		roomName: 'Second table',
		minPlayers: 1,
		maxPlayers: 6
	});
	const peer = await (
		await clientFor(guest)
	).joinById<BoardGameRoomState>(host.roomId, { privateRoomId });
	try {
		const accepted: { session: string; receipt: unknown }[] = [];
		const rejected: { session: string; receipt: unknown }[] = [];
		for (const room of [host, peer]) {
			room.onMessage('rules:accepted', (receipt) =>
				accepted.push({ session: room.sessionId, receipt })
			);
			room.onMessage('rules:rejected', (receipt) =>
				rejected.push({ session: room.sessionId, receipt })
			);
			room.send('cmd', { commandType: 'ready', payload: {} });
		}
		await expect.poll(() => peer.state.phase).toBe('playing');
		expect(peer.state.maxPlayers).toBe(2);
		await expect.poll(() => host.state.seats?.size).toBe(1);
		expect(peer.state.seats.size).toBe(1);
		const seat = (room: typeof host) => [...room.state.seats.values()][0];
		const choices = (room: typeof host): RulesChoice[] => JSON.parse(seat(room).choices);
		const [picker, waiting] = choices(host).length ? [host, peer] : [peer, host];
		const packet = choices(picker);
		const hidden = JSON.stringify(waiting.state);
		expect(choices(waiting)).toEqual([]);
		expect([...seat(waiting).hand]).toEqual([]);
		expect(packet).toHaveLength(3);
		for (const choice of packet) {
			if (choice.type !== 'play') throw new Error('Expected three playable cards');
			const face = picker.state.faces.get(choice.cardId)?.url;
			expect(face).toBeTruthy();
			expect(hidden).not.toContain(face);
			expect(hidden).not.toContain(choice.cardId);
			expect(hidden).not.toContain(choice.id);
		}
		const pick = { revision: seat(picker).revision, id: packet[0].id };
		waiting.send('cmd', {
			commandType: 'init',
			payload: { tableItems: [{ id: 'a', type: 'card', componentIds: ['a'], x: 0, y: 0 }] }
		});
		waiting.send('rules:move', pick);
		const expired = { ...pick, code: 'expired' };
		await expect.poll(() => rejected).toEqual([{ session: waiting.sessionId, receipt: expired }]);
		expect(seat(waiting).revision).toBe(pick.revision);
		picker.send('rules:move', pick);
		picker.send('rules:move', pick);
		await expect
			.poll(() => accepted)
			.toEqual([
				{ session: picker.sessionId, receipt: { ...pick, committedRevision: pick.revision + 1 } }
			]);
		// In-flight duplicates coalesce. A replay after commit has its own rejection.
		picker.send('rules:move', pick);
		await expect
			.poll(() => rejected)
			.toEqual([
				{ session: waiting.sessionId, receipt: expired },
				{ session: picker.sessionId, receipt: expired }
			]);
		expect(accepted).toHaveLength(1);
		await expect.poll(() => choices(waiting).length).toBe(2);
		await expect.poll(() => seat(picker).revision).toBe(pick.revision + 1);
		expect(seat(waiting).revision).toBe(pick.revision + 1);
		expect(waiting.state.components.has('a')).toBe(false);
		const cardId = seat(waiting).playedCard;
		expect(seat(waiting).playedBy).toBe(picker.sessionId);
		expect(waiting.state.positions.get(cardId)?.visible).toBe(true);
		expect(waiting.state.faces?.has(cardId)).toBeFalsy();
		expect(picker.state.faces?.size ?? 0).toBe(0);
		expect([...seat(picker).hand]).toEqual([]);
		for (const id of seat(waiting).hand) {
			expect(waiting.state.faces.has(id)).toBe(true);
			expect(JSON.stringify(picker.state)).not.toContain(id);
			expect(packet.some((option) => option.type === 'play' && option.cardId === id)).toBe(false);
		}
		const remaining = [...seat(waiting).hand];
		const next = { revision: seat(waiting).revision, id: choices(waiting)[0].id };
		const replacement = await (
			await clientFor(waiting === host ? page : guest)
		).joinById<BoardGameRoomState>(host.roomId, { privateRoomId });
		try {
			await expect.poll(() => replacement.state.seats?.size).toBe(1);
			expect([...seat(replacement).hand]).toEqual(remaining);
			expect(choices(replacement)[0].id).toBe(next.id);
			replacement.onMessage('rules:accepted', (receipt) =>
				accepted.push({ session: replacement.sessionId, receipt })
			);
			replacement.send('rules:move', next);
			await expect
				.poll(() => accepted.at(-1))
				.toEqual({
					session: replacement.sessionId,
					receipt: { ...next, committedRevision: next.revision + 1 }
				});
			await expect.poll(() => seat(picker).revision).toBe(next.revision + 1);
			expect(seat(picker).playedBy).toBe(replacement.sessionId);
			expect(remaining).toContain(seat(picker).playedCard);
			expect(picker.state.faces.has(seat(picker).playedCard)).toBe(false);
			expect(seat(picker).hand.length).toBe(3);
			await expect.poll(() => replacement.state.faces.size).toBe(0);
		} finally {
			await replacement.leave();
		}
	} finally {
		await Promise.all([host.leave(), peer.leave(), guest.close()]);
	}
});

test('playtest invitees share private room state', async ({ page, browser }) => {
	test.setTimeout(120_000);
	const secondContext = await browser.newContext({
		baseURL: test.info().project.use.baseURL as string | undefined
	});
	const secondPage = await secondContext.newPage();

	try {
		await signUp(page);
		await seedPixiProject(page, 'pixi-play-smoke');

		const inviteUrl = await startPlaytestAndGetInvite(page, 'pixi-play-smoke');

		await createPlaytestRoom(page, inviteUrl, 'Shared room');

		await openAnonymousPlaytestInvite(secondPage, inviteUrl);
		await openPlaytestRoomList(secondPage, inviteUrl);
		await joinPlaytestRoom(secondPage, inviteUrl, 'Shared room');
		const playtestStartFailures = collectPlaytestStartFailures(page, secondPage);
		await page.getByRole('button', { name: 'Ready' }).click();
		await readyAndWaitForPixi(secondPage);
		await waitForPixi(page);
		playtestStartFailures.stop();
		expect(playtestStartFailures.failures).toEqual([]);

		let firstStackId: string | null = null;
		await expect
			.poll(
				async () => {
					const state = await pixiState(page);
					firstStackId = state.visibleStackIds[0] ?? null;
					return state.visibleStackIds.length;
				},
				{ timeout: 20_000 }
			)
			.toBe(1);

		expect(firstStackId).toBeTruthy();
		await pixiClick(page, firstStackId!);
		await page.keyboard.press('d');

		let handCardId: string | null = null;
		await expect
			.poll(
				async () => {
					const state = await pixiState(page);
					handCardId = state.handCardIds[0] ?? null;
					return state.handCardIds.length;
				},
				{ timeout: 20_000 }
			)
			.toBe(1);

		expect(handCardId).toBeTruthy();
		const hostHand = secondPage.getByLabel('Playtest E2E hand');
		await expect(hostHand).toHaveText('1');
		const hostCursor = secondPage.getByRole('img', { name: 'Playtest E2E cursor' });
		await expect(hostCursor).toBeVisible();
		await page.locator('canvas').hover({ position: await pixiPoint(page, handCardId!) });
		await expect(hostCursor).toHaveCount(0);
		await pixiDragTo(page, handCardId!, { x: 640, y: 220 });

		await expect
			.poll(
				async () => {
					const state = await pixiState(secondPage);
					return {
						playedCardIsVisible: state.visibleBoardCardIds.includes(handCardId!),
						handCardIds: state.handCardIds
					};
				},
				{ timeout: 20_000 }
			)
			.toEqual({
				playedCardIsVisible: true,
				handCardIds: []
			});

		await expect(hostHand).toHaveText('0');
		await test.step('follow the guest cursor to the same card after rotating the camera', async () => {
			const guestCursor = page.getByRole('img', { name: 'Anonymous Playtester cursor' });
			await secondPage
				.locator('canvas')
				.hover({ position: await pixiPoint(secondPage, handCardId!) });
			await expect(guestCursor).toBeVisible();
			await expect(
				secondPage.getByRole('img', { name: 'Anonymous Playtester cursor' })
			).toHaveCount(0);
			await page.keyboard.press(']');
			await expect.poll(async () => (await pixiState(page)).cameraRotation).toBe(90);
			await guestCursor.scrollIntoViewIfNeeded();
			const tip = await guestCursor.boundingBox();
			if (!tip) throw new Error('Guest cursor was not visible');
			await page.mouse.click(tip.x, tip.y);
			await page.keyboard.press('d');
			await expect.poll(async () => (await pixiState(page)).handCardIds).toEqual([handCardId]);

			await secondPage.close();
			await expect(guestCursor).toHaveCount(0);
		});
	} finally {
		await secondContext.close();
	}
});

test('playtest card rotations sync on the first press and after dragging and zooming', async ({
	page,
	browser
}) => {
	test.setTimeout(120_000);
	const guest = await browser.newPage({ baseURL: test.info().project.use.baseURL });
	const card = setupPlayCards.rotationTable;
	try {
		await guest.emulateMedia({ reducedMotion: 'reduce' });
		await signUp(page);
		await writeSharedSetupPlayProject(page);
		const invite = await startPlaytestAndGetInvite(page, setupPlayProjectSlug);
		await createPlaytestRoom(page, invite, 'Rotation room');
		await signUp(guest);
		await joinPlaytestRoom(guest, invite, 'Rotation room');
		await page.getByRole('button', { name: 'Ready' }).click();
		await readyAndWaitForPixi(guest);
		await waitForPixi(page);
		await expect.poll(async () => (await pixiState(page)).visibleBoardCardIds).toContain(card);

		await pixiClick(page, card);
		await expect.poll(async () => (await pixiState(guest)).remoteSelectionIds).toEqual([card]);
		const center = await pixiPoint(guest, card);
		await page.keyboard.press('e');
		await expect.poll(async () => (await pixiState(guest)).rotations[card].state).toBe(90);

		// The other player can still pick up the card at its original center.
		await guest.locator('canvas').click({ position: center });
		await expect.poll(async () => (await pixiState(page)).remoteSelectionIds).toEqual([card]);

		await pixiDragTo(page, card, { x: 619, y: 234 });
		await page.mouse.wheel(0, -150);
		await page.keyboard.press('e');
		await page.keyboard.press('e');
		await expect.poll(async () => (await pixiState(guest)).rotations[card].state).toBe(270);

		await guest.keyboard.press('q');
		await expect.poll(async () => (await pixiState(page)).rotations[card].state).toBe(180);
	} finally {
		await guest.close();
	}
});

test('playtest selections are shared on the table and private in hand', async ({
	page,
	browser
}) => {
	test.setTimeout(120_000);
	const guest = await browser.newPage({ baseURL: test.info().project.use.baseURL });
	const card = setupPlayCards.flipTable;
	const deck = 'stack-back-deck';
	try {
		await signUp(page);
		await writeSharedSetupPlayProject(page);
		const invite = await startPlaytestAndGetInvite(page, setupPlayProjectSlug);
		await createPlaytestRoom(page, invite, 'Selection room');
		await signUp(guest);
		await joinPlaytestRoom(guest, invite, 'Selection room');
		await page.getByRole('button', { name: 'Ready' }).click();
		await readyAndWaitForPixi(guest);
		await waitForPixi(page);
		await expect.poll(async () => (await pixiState(page)).visibleBoardCardIds).toContain(card);

		await pixiClick(page, card);
		await expect.poll(async () => (await pixiState(guest)).remoteSelectionIds).toEqual([card]);
		await guest.keyboard.down('Control');
		await pixiClick(guest, deck);
		await pixiClick(guest, card);
		await guest.keyboard.up('Control');
		await expect
			.poll(async () => (await pixiState(page)).remoteSelectionIds.sort())
			.toEqual([card, deck].sort());

		// A shared selection does not prevent the other player from drawing.
		await page.keyboard.press('d');
		await expect.poll(async () => (await pixiState(page)).handCardIds).toEqual([card]);
		await expect.poll(async () => (await pixiState(page)).remoteSelectionIds).toEqual([deck]);
		await expect.poll(async () => (await pixiState(guest)).remoteSelectionIds).toEqual([]);
		await pixiClick(page, card);
		await page.keyboard.down('Control');
		await pixiClick(page, deck);
		await page.keyboard.up('Control');
		await expect.poll(async () => (await pixiState(guest)).remoteSelectionIds).toEqual([deck]);

		await guest.close();
		await expect.poll(async () => (await pixiState(page)).remoteSelectionIds).toEqual([]);
	} finally {
		await guest.close();
	}
});

test('slight pointer movement during a click does not lock the deck for other players', async ({
	page,
	browser
}) => {
	test.setTimeout(120_000);
	const guest = await browser.newPage({ baseURL: test.info().project.use.baseURL });
	const deck = 'stack-back-deck';
	const { stackDraw, stackFillerOne, stackFillerTwo } = setupPlayCards;

	try {
		await signUp(page);
		await writeSharedSetupPlayProject(page);
		const invite = await startPlaytestAndGetInvite(page, setupPlayProjectSlug);
		await createPlaytestRoom(page, invite, 'Draw room');
		await signUp(guest);
		await joinPlaytestRoom(guest, invite, 'Draw room');
		await page.getByRole('button', { name: 'Ready' }).click();
		await readyAndWaitForPixi(guest);
		await waitForPixi(page);

		await expect.poll(async () => (await pixiState(page)).visibleStackIds).toContain(deck);
		const point = await pixiPoint(page, deck);
		await pixiDragTo(page, deck, { x: point.x + 4, y: point.y });
		await page.keyboard.press('d');
		await expect
			.poll(async () => (await pixiState(guest)).stackComponentIds[deck])
			.toEqual([stackFillerOne, stackFillerTwo]);

		await pixiClick(guest, deck);
		await guest.keyboard.press('d');
		await expect
			.poll(async () => (await pixiState(guest)).visibleBoardCardIds)
			.toContain(stackFillerOne);
		await expect
			.poll(async () => (await pixiState(page)).visibleBoardCardIds)
			.toContain(stackFillerOne);
		await guest.keyboard.press('d');
		await expect
			.poll(async () => (await pixiState(page)).visibleBoardCardIds)
			.not.toContain(stackFillerOne);
		expect((await pixiState(page)).handCardIds).toEqual([stackDraw]);
		expect((await pixiState(guest)).handCardIds.sort()).toEqual([stackFillerOne, stackFillerTwo]);
	} finally {
		await guest.close();
	}
});

test('playtest invitees sync fixed slot parenting when another player moves a card', async ({
	page,
	browser
}) => {
	test.setTimeout(120_000);
	const secondContext = await browser.newContext({
		baseURL: test.info().project.use.baseURL as string | undefined
	});
	const secondPage = await secondContext.newPage();
	const cardId = setupPlayCards.dragDraw;
	const slotTargetId = setupSlotCellTargetId('drag-slot');

	try {
		await signUp(page);
		await writeSharedSetupPlayProject(page);

		const inviteUrl = await startPlaytestAndGetInvite(page, setupPlayProjectSlug);

		await createPlaytestRoom(page, inviteUrl, 'Fixed slot room');

		await signUp(secondPage);
		await joinPlaytestRoom(secondPage, inviteUrl, 'Fixed slot room');
		await page.getByRole('button', { name: 'Ready' }).click();
		await readyAndWaitForPixi(secondPage);
		await waitForPixi(page);

		await expect
			.poll(async () => (await pixiState(page)).visibleStackIds, { timeout: 20_000 })
			.toContain('drag-deck');
		await pixiClick(page, 'drag-deck');
		await page.keyboard.press('d');
		await expect.poll(async () => (await pixiState(page)).handCardIds).toContain(cardId);
		await pixiDragTo(page, cardId, await pixiSlotPoint(page, 'drag-slot'));

		await expect
			.poll(
				async () => {
					const state = await pixiState(secondPage);
					return {
						visible: state.visibleBoardCardIds.includes(cardId),
						parentId: state.parentIds[cardId]
					};
				},
				{ timeout: 20_000 }
			)
			.toEqual({
				visible: true,
				parentId: slotTargetId
			});

		await pixiDragTo(secondPage, cardId, await pixiPoint(secondPage, setupPlayCards.rotationTable));

		await expect
			.poll(
				async () => {
					const firstState = await pixiState(page);
					const secondState = await pixiState(secondPage);
					return {
						firstParentId: firstState.parentIds[cardId],
						secondParentId: secondState.parentIds[cardId]
					};
				},
				{ timeout: 20_000 }
			)
			.toEqual({
				firstParentId: 'table',
				secondParentId: 'table'
			});
	} finally {
		await secondContext.close();
	}
});

test('playtest invitee notes are imported into the creator game feedback folder', async ({
	page,
	browser
}) => {
	test.setTimeout(120_000);
	const secondContext = await browser.newContext({
		baseURL: test.info().project.use.baseURL as string | undefined
	});
	const secondPage = await secondContext.newPage();

	try {
		await signUp(page);
		await seedPixiProject(page, 'pixi-play-smoke');

		const inviteUrl = await startPlaytestAndGetInvite(page, 'pixi-play-smoke');

		await createPlaytestRoom(page, inviteUrl, 'Feedback room');
		await openAnonymousPlaytestInvite(secondPage, inviteUrl);
		await joinPlaytestRoom(secondPage, inviteUrl, 'Feedback room');
		await page.getByRole('button', { name: 'Ready' }).click();
		await readyAndWaitForPixi(secondPage);
		await waitForPixi(page);

		await secondPage.getByRole('button', { name: 'Playtest notes' }).click();
		await secondPage
			.getByRole('textbox', { name: 'Playtest note' })
			.fill('This worked well.\n<script>alert("xss")</script>');
		const feedbackPost = secondPage.waitForResponse(
			(response) =>
				response.request().method() === 'POST' &&
				/\/api\/playtests\/[0-9a-f-]+\/feedback$/.test(new URL(response.url()).pathname)
		);
		await secondPage.getByRole('button', { name: 'Submit note' }).click();
		expect((await feedbackPost).ok()).toBe(true);

		await page.goto(appPath('/games/pixi-play-smoke'));
		await expect
			.poll(async () => readFeedbackMarkdownFiles(page, 'pixi-play-smoke'), { timeout: 5_000 })
			.toEqual([]);

		await page.goto(appPath('/games/pixi-play-smoke/playtests'));
		await expect(page.getByText('Playtest note')).toBeVisible({ timeout: 20_000 });
		await expect(page.getByText('This worked well.')).toBeVisible();
		await expect(page.getByText('Imported 1 feedback note')).toBeVisible({ timeout: 20_000 });
		await expect(page.getByRole('button', { name: 'Refresh feedback' })).toHaveCount(0);
		await expect(page.getByRole('button', { name: 'Import new feedback' })).toHaveCount(0);
		await expect
			.poll(async () => readFeedbackMarkdownFilePaths(page, 'pixi-play-smoke'))
			.toContainEqual(
				expect.stringMatching(
					/^playtest-session-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[0-9a-f]{8}\//
				)
			);

		await expect
			.poll(
				async () =>
					(await readFeedbackMarkdownFiles(page, 'pixi-play-smoke')).find((note) =>
						note.includes('This worked well.')
					) ?? '',
				{ timeout: 20_000 }
			)
			.toContain('This worked well.\n\n&lt;script&gt;alert("xss")&lt;/script&gt;');
		await expect
			.poll(
				async () =>
					(await readFeedbackMarkdownFiles(page, 'pixi-play-smoke')).find((note) =>
						note.includes('This worked well.')
					) ?? ''
			)
			.not.toContain('@example.com');
		await expect
			.poll(
				async () =>
					(await readFeedbackMarkdownFiles(page, 'pixi-play-smoke')).find((note) =>
						note.includes('This worked well.')
					) ?? ''
			)
			.not.toContain('authorEmail');
	} finally {
		await secondContext.close();
	}
});
