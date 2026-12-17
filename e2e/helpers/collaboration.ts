import { expect, type Page } from '@playwright/test';
import { openOpfsSeedPage, readOpfsText, saveOpfsStoragePreference } from './opfs';

export async function joinProject(owner: Page, collaborator: Page, folder: string) {
	await owner.getByRole('button', { name: 'Share project' }).click();
	const invitation = await owner.getByLabel('Project sharing link').inputValue();
	expect(invitation).toContain('/app/games/join#automerge:');
	await owner.keyboard.press('Escape');
	await openOpfsSeedPage(collaborator);
	await saveOpfsStoragePreference(collaborator);
	await collaborator.goto(invitation);
	await expect(collaborator.getByRole('heading', { name: 'Join Project' }).last()).toBeVisible();
	await collaborator.getByLabel('Project folder name').fill(folder);
	await collaborator.getByRole('button', { name: 'Join project', exact: true }).click();
	await expect(collaborator).toHaveURL(new RegExp(`/app/games/${folder}$`));
	await expect(collaborator.getByText('Edit Board Game')).toBeVisible();
}

export async function readDeckMembers(page: Page, project: string, deck: string) {
	const config: { projections: Record<string, { path: string; url: string }> } = JSON.parse(
		await readOpfsText(page, `/${project}/.automerge/config.json`)
	);
	return Object.entries(config.projections).filter(([, member]) =>
		member.path.startsWith(`components/${deck}/`)
	);
}
