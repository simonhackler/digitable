import { expect, type Page } from '@playwright/test';

export interface PixiPlayState {
	visibleStackIds: string[];
	texturedIds: string[];
	stackComponentIds: Record<string, string[]>;
	visibleBoardCardIds: string[];
	handCardIds: string[];
	remoteSelectionIds: string[];
	parentIds: Record<string, string>;
	cameraRotation: number;
	rotations: Record<string, { state: number; visual: number }>;
	cardFaces: Record<
		string,
		{
			isFaceUp: boolean;
			frontVisible: boolean;
			frontSource?: string;
			frontRenderable: boolean;
			backVisible: boolean;
			backRenderable: boolean;
			backWidth: number;
			backHeight: number;
		}
	>;
	strokes: {
		id: string;
		componentId: string;
		face: 'front' | 'back';
		visible: boolean;
		parentId: string | null;
		points: number;
		width: number;
	}[];
}

type PixiBounds = {
	x: number;
	y: number;
	width: number;
	height: number;
	centerX: number;
	centerY: number;
};

type PixiBridgeWindow = Window & {
	__PIXI_E2E__?: {
		state: () => PixiPlayState;
		bounds: (id: string) => PixiBounds | null;
		contentBounds: (id: string) => PixiBounds | null;
		clickPoint: (id: string) => { x: number; y: number } | null;
		slotPoint: (id: string, cellIndex?: number) => { x: number; y: number } | null;
	};
};

export async function pixiBounds(page: Page, id: string) {
	const bounds = await page.evaluate(
		(targetId) => (window as PixiBridgeWindow).__PIXI_E2E__!.bounds(targetId),
		id
	);
	if (!bounds) {
		throw new Error(`No Pixi bounds found for "${id}"`);
	}
	return bounds;
}

export async function pixiContentBounds(page: Page, id: string) {
	const bounds = await page.evaluate(
		(targetId) => (window as PixiBridgeWindow).__PIXI_E2E__!.contentBounds(targetId),
		id
	);
	if (!bounds) {
		throw new Error(`No Pixi content bounds found for "${id}"`);
	}
	return bounds;
}

export async function pixiPoint(page: Page, id: string) {
	const point = await page.evaluate(
		(targetId) => (window as PixiBridgeWindow).__PIXI_E2E__!.clickPoint(targetId),
		id
	);
	if (!point) {
		throw new Error(`No Pixi click point found for "${id}"`);
	}
	return point;
}

export async function pixiSlotPoint(page: Page, id: string, cellIndex = 0) {
	const point = await page.evaluate(
		({ slotId, index }) => (window as PixiBridgeWindow).__PIXI_E2E__!.slotPoint(slotId, index),
		{ slotId: id, index: cellIndex }
	);
	if (!point) {
		throw new Error(`No Pixi slot point found for "${id}"`);
	}
	return point;
}

export async function waitForPixi(page: Page) {
	await page.waitForFunction(() => Boolean((window as PixiBridgeWindow).__PIXI_E2E__));
}

async function readPixi<T>(page: Page, read: () => T | undefined): Promise<T> {
	// Most reads already have a live bridge. Wait only on initial load or reload.
	for (let attempt = 0; attempt < 3; attempt += 1) {
		try {
			if (attempt > 0) await waitForPixi(page);
			const value = await page.evaluate(read);
			if (value !== undefined) return value;
		} catch (error) {
			if (
				attempt === 2 ||
				!(error instanceof Error && error.message.includes('Execution context was destroyed'))
			) {
				throw error;
			}
		}
	}
	throw new Error('Pixi bridge disappeared while reading state');
}

export function pixiState(page: Page) {
	return readPixi(page, () => (window as PixiBridgeWindow).__PIXI_E2E__?.state());
}

export function pixiHand(page: Page) {
	return readPixi(page, () => (window as PixiBridgeWindow).__PIXI_E2E__?.state().handCardIds);
}

export async function waitForPixiHand(page: Page, size: number) {
	let hand: string[] = [];
	await expect
		.poll(async () => {
			hand = await pixiHand(page);
			return hand;
		})
		.toHaveLength(size);
	return hand;
}

export async function pixiClick(page: Page, id: string) {
	const point = await pixiPoint(page, id);

	await page.locator('canvas').click({
		position: {
			x: point.x,
			y: point.y
		}
	});
}

export async function pixiDragTo(
	page: Page,
	id: string,
	target: { x: number; y: number },
	options: { key?: string } = {}
) {
	const canvas = page.locator('canvas');
	await expect(canvas).toBeVisible();
	const { point, x, y } = await canvas.evaluate((element, targetId) => {
		const point = (window as PixiBridgeWindow).__PIXI_E2E__!.clickPoint(targetId);
		const { x, y } = element.getBoundingClientRect();
		return { point, x, y };
	}, id);
	if (!point) throw new Error(`No Pixi click point found for "${id}"`);

	await page.mouse.move(x + point.x, y + point.y);
	if (options.key) await page.keyboard.down(options.key);
	await page.mouse.down();
	// Cross the drag threshold, move the lifted card, then reach the drop target.
	await page.mouse.move(x + target.x, y + target.y, { steps: 3 });
	await page.mouse.up();
	if (options.key) await page.keyboard.up(options.key);
}
