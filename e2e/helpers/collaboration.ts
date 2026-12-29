import { expect, type Page } from '@playwright/test';
import { openOpfsSeedPage, readOpfsText, saveOpfsStoragePreference } from './opfs';

export async function joinProject(owner: Page, collaborator: Page, folder: string) {
	await owner.getByRole('button', { name: 'Share project' }).click();
	await owner.getByRole('button', { name: 'Enable cloud sync' }).click();
	await owner.getByRole('button', { name: 'Create invitation' }).click({ timeout: 10_000 });
	const invitation = await owner.getByLabel('Project sharing link').inputValue();
	expect(invitation).toMatch(/\/app\/games\/join#[\w-]{43}$/);
	await owner.keyboard.press('Escape');
	await openOpfsSeedPage(collaborator);
	await saveOpfsStoragePreference(collaborator);
	await collaborator.goto(invitation);
	await expect(collaborator.getByRole('heading', { name: 'Join Project' }).last()).toBeVisible();
	await collaborator.getByLabel('Project folder name').fill(folder);
	await collaborator.getByRole('button', { name: 'Join project', exact: true }).click();
	await expect(collaborator).toHaveURL(new RegExp(`/app/games/${folder}$`), { timeout: 20_000 });
	await expect(collaborator.getByText('Edit Board Game')).toBeVisible();
	return invitation;
}

export async function readDeckMembers(page: Page, project: string, deck: string) {
	const config: { projections: Record<string, { path: string; url: string }> } = JSON.parse(
		await readOpfsText(page, `/${project}/.automerge/v3/config.json`)
	);
	return Object.entries(config.projections).filter(([, member]) =>
		member.path.startsWith(`components/${deck}/`)
	);
}
