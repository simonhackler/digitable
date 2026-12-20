import { expect, test } from '@playwright/test';

test('the development entry point signs two independent players into the same playtest', async ({
	page,
	browser,
	baseURL
}) => {
	await page.goto('/app/games');
	expect((await page.request.get('/app/api/sync-auth')).status()).toBe(401);

	await page.goto('/app');
	await expect(page).toHaveURL(/\/app\/games$/);
	await expect(page.getByRole('link', { name: 'Demo User 1' })).toBeVisible();

	const game = Buffer.from(JSON.stringify({ minPlayers: 2, maxPlayers: 2 }));
	const created = await page.request.post('/app/api/playtests', {
		data: {
			projectName: 'Demo multiplayer',
			files: [
				{
					path: 'game.json',
					contentType: 'application/json',
					contentBase64: game.toString('base64'),
					size: game.length
				}
			]
		}
	});
	await expect(created).toBeOK();
	const { playtestId } = await created.json();

	const second = await browser.newPage({ baseURL });
	try {
		await page.goto(`/app?player=1&playtest=${playtestId}`);
		await second.goto(`/app?player=2&playtest=${playtestId}`);
		for (const player of [page, second]) {
			await expect(
				player.getByRole('heading', { name: /Rooms for Demo multiplayer/ })
			).toBeVisible();
			await expect(await player.request.get('/app/api/sync-auth')).toBeOK();
		}

		await second.goto('/app');
		await expect(second.getByRole('link', { name: 'Demo User 2' })).toBeVisible();
	} finally {
		await second.close();
	}
});
