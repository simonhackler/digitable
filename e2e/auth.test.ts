import { expect, test } from '@playwright/test';

test.setTimeout(60000);

test('social auth controls are hidden without provider credentials', async ({ page }) => {
	test.skip(
		Boolean(
			(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET) ||
			(process.env.DISCORD_CLIENT_ID && process.env.DISCORD_CLIENT_SECRET)
		),
		'Social auth credentials are configured'
	);

	await page.goto('/app/sign-in', { waitUntil: 'networkidle' });
	await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible();
	await expect(page.getByRole('button', { name: 'Continue with Google' })).toBeHidden();
	await expect(page.getByRole('button', { name: 'Continue with Discord' })).toBeHidden();

	await page.goto('/app/sign-up', { waitUntil: 'networkidle' });
	await expect(page.getByRole('heading', { name: 'Create your Digitable account' })).toBeVisible();
	await expect(page.getByRole('button', { name: 'Continue with Google' })).toBeHidden();
	await expect(page.getByRole('button', { name: 'Continue with Discord' })).toBeHidden();
});
