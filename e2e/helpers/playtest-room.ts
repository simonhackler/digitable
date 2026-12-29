import { expect, type Page } from '@playwright/test';

export async function openPlaytestRoomList(page: Page, inviteUrl: string) {
	await page.goto(`${inviteUrl}?e2e=1`);
	await expect(page).toHaveURL(/\/app\/playtests\/[0-9a-f-]+\?e2e=1$/);
	await expect(page.locator('[data-sidebar="sidebar"]')).toHaveCount(0);
	await expect(page.getByRole('heading', { name: /Rooms for/ })).toBeVisible();
}

export async function createPlaytestRoom(
	page: Page,
	inviteUrl: string,
	roomName: string,
	password = ''
) {
	await openPlaytestRoomList(page, inviteUrl);
	await page.getByRole('button', { name: 'Create Room' }).click();
	const dialog = page.getByRole('dialog');
	await dialog.getByLabel('Name').fill(roomName);
	if (password) await dialog.getByLabel('Password').fill(password);
	await dialog.getByRole('button', { name: 'Create Room' }).click();
	await expect(page).toHaveURL(/\/app\/playtests\/[0-9a-f-]+\/rooms\/[A-Za-z0-9_-]+\?e2e=1$/, {
		timeout: 45_000
	});
	await expect(page.getByRole('heading', { name: roomName })).toBeVisible();
	await expect(page.getByText('Playtest E2E (You)')).toBeVisible();
	await expect(page.getByRole('button', { name: 'Ready' })).toBeVisible();
	return page.url();
}

export async function joinPlaytestRoom(
	page: Page,
	inviteUrl: string,
	roomName: string,
	password = ''
) {
	await openPlaytestRoomList(page, inviteUrl);
	await page.getByRole('button', { name: new RegExp(roomName) }).click();
	if (password) {
		const dialog = page.getByRole('dialog');
		await dialog.getByLabel('Password').fill(password);
		await dialog.getByRole('button', { name: 'Join room' }).click();
	}
	await expect(page).toHaveURL(/\/app\/playtests\/[0-9a-f-]+\/rooms\/[A-Za-z0-9_-]+\?e2e=1$/);
	await expect(page.getByRole('heading', { name: roomName })).toBeVisible();
}
