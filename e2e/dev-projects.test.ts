import { expect, test } from '@playwright/test';

test('reopens a worktree project after consecutive deck deletions and reuses an empty folder name', async ({
	page
}) => {
	test.setTimeout(60_000);
	const project = `dev-projects-e2e-${crypto.randomUUID()}`;
	await page.goto('/app/games');
	try {
		await page.evaluate(async (project) => {
			const svg =
				'<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><rect id="original" width="100" height="100"/></svg>';
			const files: Record<string, string> = {
				'game.json': JSON.stringify({
					name: project,
					minPlayers: 1,
					maxPlayers: 4,
					description: 'Deck cleanup fixture',
					tags: []
				}),
				'components/notes/notes.txt': 'Keep these notes'
			};
			for (const deck of ['notes', 'first', 'second', 'remaining']) {
				for (const side of ['front', 'back']) files[`components/${deck}/${side}.svg`] = svg;
			}
			// Like Automerge's initial flush, these writes share newly created directories.
			const responses = await Promise.all(
				Object.entries(files).map(([path, body]) =>
					fetch(`/app/api/dev-projects?operation=write&path=${project}/${path}`, {
						method: 'POST',
						body
					})
				)
			);
			for (const response of responses) {
				if (!response.ok) throw new Error(`${response.url}: ${await response.text()}`);
			}
		}, project);
		await page.goto(`/app/games/${project}`);
		await expect(page.getByText('Edit Board Game')).toBeVisible();
		await page.getByRole('button', { name: 'Decks', exact: true }).click();
		for (const deck of ['notes', 'first', 'second']) {
			await page.getByRole('button', { name: `More for ${deck}`, exact: true }).click();
			await page.getByRole('menuitem', { name: 'Delete', exact: true }).click();
		}
		await page.reload();
		await expect(page.getByText('Edit Board Game')).toBeVisible();
		await page.getByRole('button', { name: 'Decks', exact: true }).click();
		await page.getByRole('button', { name: 'New', exact: true }).click();
		await page.getByPlaceholder('deck name').fill('first');
		await page.getByRole('button', { name: 'Create new deck' }).click();
		await expect(page).toHaveURL(new RegExp(`/app/games/${project}/decks/first/editor`));
		await expect(page.getByRole('toolbar', { name: 'Layout editor toolbar' })).toBeVisible();
		const files = await page.evaluate(async (project) => {
			// Nonrecursive removal must still protect directories that contain files.
			const protectedDirectory = await fetch(
				`/app/api/dev-projects?path=${project}/components/remaining`,
				{ method: 'DELETE' }
			);
			const results: Record<string, string> = {};
			for (const path of [
				'components/notes/notes.txt',
				'components/remaining/front.svg',
				'components/first/front.svg'
			]) {
				const response = await fetch(
					`/app/api/dev-projects?operation=read&path=${project}/${path}`
				);
				if (!response.ok) throw new Error(await response.text());
				results[path] = await response.text();
			}
			return { contents: results, status: protectedDirectory.status };
		}, project);
		expect(files.contents['components/notes/notes.txt']).toBe('Keep these notes');
		expect(files.contents['components/remaining/front.svg']).toContain('original');
		expect(files.contents['components/first/front.svg']).not.toContain('original');
		expect(files.status).toBe(409);
		await page.reload();
		await expect(page.getByRole('toolbar', { name: 'Layout editor toolbar' })).toBeVisible();
	} finally {
		await page.goto('/app/games');
		await page.evaluate(async (project) => {
			const response = await fetch(`/app/api/dev-projects?path=${project}`, {
				method: 'DELETE',
				headers: { 'X-Recursive': 'true' }
			});
			if (!response.ok && response.status !== 404) throw new Error(await response.text());
		}, project);
	}
});

test('removing an open worktree project updates both tabs without recreating its folder', async ({
	page
}) => {
	const project = `dev-projects-e2e-${crypto.randomUUID()}`;
	await page.goto('/app/games');
	await page.evaluate(async (project) => {
		for (const name of [project, `${project}-remaining`]) {
			const response = await fetch(`/app/api/dev-projects?operation=write&path=${name}/game.json`, {
				method: 'POST',
				body: JSON.stringify({
					name,
					minPlayers: 1,
					maxPlayers: 4,
					description: 'Temporary project',
					tags: []
				})
			});
			if (!response.ok) throw new Error(await response.text());
		}
	}, project);
	const peer = await page.context().newPage();
	try {
		await expect(page.getByRole('main').getByText(project, { exact: true })).toBeVisible();
		await peer.goto(`/app/games/${project}`);
		await expect(peer.getByLabel('Game Description')).toHaveValue('Temporary project');
		await page.evaluate(async (project) => {
			const response = await fetch(`/app/api/dev-projects?path=${project}`, {
				method: 'DELETE',
				headers: { 'X-Recursive': 'true' }
			});
			if (!response.ok) throw new Error(await response.text());
		}, project);
		await expect(page.getByRole('main').getByText(project, { exact: true })).toHaveCount(0);
		await peer.getByRole('link', { name: 'Back to games', exact: true }).click();
		await expect(peer.getByRole('heading', { name: 'Board Games' })).toBeVisible();
		await peer.getByRole('main').getByText(`${project}-remaining`, { exact: true }).click();
		await expect(peer.getByLabel('Game Name', { exact: true })).toBeVisible();
		expect(
			await page.evaluate(
				async (project) =>
					(await fetch(`/app/api/dev-projects?operation=list&path=${project}`)).status,
				project
			)
		).toBe(404);
	} finally {
		await peer.close();
		await page.goto('/app/games');
		await page.evaluate(async (project) => {
			for (const name of [project, `${project}-remaining`]) {
				const response = await fetch(`/app/api/dev-projects?path=${name}`, {
					method: 'DELETE',
					headers: { 'X-Recursive': 'true' }
				});
				if (!response.ok && response.status !== 404) throw new Error(await response.text());
			}
		}, project);
	}
});

test('observes external project edits without rereading idle project files', async ({ page }) => {
	test.setTimeout(45000);
	const project = `dev-projects-e2e-${crypto.randomUUID()}`;
	await page.goto('/app/games');
	const metadata = {
		name: project,
		minPlayers: 1,
		maxPlayers: 4,
		description: 'Before external edit',
		tags: []
	};
	await page.evaluate(
		async ({ project, metadata }) => {
			const response = await fetch(
				`/app/api/dev-projects?operation=write&path=${project}/game.json`,
				{
					method: 'POST',
					body: JSON.stringify(metadata)
				}
			);
			if (!response.ok) throw new Error(await response.text());
		},
		{ project, metadata }
	);
	try {
		await page.goto(`/app/games/${project}`);
		await expect(page.getByLabel('Game Description')).toHaveValue(metadata.description);
		const reads: string[] = [];
		page.on('request', (request) => {
			const url = new URL(request.url());
			if (
				url.pathname === '/app/api/dev-projects' &&
				url.searchParams.get('operation') === 'read' &&
				url.searchParams.get('path') === `${project}/game.json`
			)
				reads.push(request.url());
		});
		for (const description of ['After external edit', 'After becoming idle']) {
			await page.evaluate(
				async ({ project, metadata, description }) => {
					const response = await fetch(
						`/app/api/dev-projects?operation=write&path=${project}/game.json`,
						{
							method: 'POST',
							body: JSON.stringify({ ...metadata, description })
						}
					);
					if (!response.ok) throw new Error(await response.text());
				},
				{ project, metadata, description }
			);
			await expect(page.getByLabel('Game Description')).toHaveValue(description);
			// Allow reconciliation to finish, then require an uninterrupted idle window.
			// A recurring two-second content poll would fail every attempt.
			await expect(async () => {
				const before = reads.length;
				await page.waitForTimeout(4500);
				expect(reads.length).toBe(before);
			}).toPass({ timeout: 15000 });
		}
	} finally {
		await page.goto('/app/games');
		await page.evaluate(async (project) => {
			const response = await fetch(`/app/api/dev-projects?path=${project}`, {
				method: 'DELETE',
				headers: { 'X-Recursive': 'true' }
			});
			if (!response.ok) throw new Error(await response.text());
		}, project);
	}
});

test('opens the worktree projects folder without asking for a folder', async ({ page }) => {
	await page.goto('/app/games');
	await expect(page.getByRole('heading', { name: 'Board Games' })).toBeVisible();
	await expect(page.getByText('pixi-play-single-card', { exact: true })).toBeVisible();
	await expect(page.getByText('Get started by picking a folder')).toHaveCount(0);
	await expect(page.getByRole('button', { name: 'Change Projects Folder' })).toBeVisible();

	const content = await page.evaluate(async () => {
		const path = `dev-projects-e2e-${crypto.randomUUID()}.txt`;
		const url = new URL('/app/api/dev-projects', location.origin);
		url.searchParams.set('path', path);
		try {
			url.searchParams.set('operation', 'write');
			const written = await fetch(url, {
				method: 'POST',
				body: new File(['Saved in this worktree'], path, { type: 'text/plain' })
			});
			if (!written.ok) throw new Error(await written.text());
			url.searchParams.set('operation', 'read');
			const read = await fetch(url);
			if (!read.ok) throw new Error(await read.text());
			return await read.text();
		} finally {
			await fetch(url, { method: 'DELETE' });
		}
	});
	expect(content).toBe('Saved in this worktree');
});

test('opens a worktree project without optional Automerge files', async ({ page }) => {
	const name = `dev-projects-e2e-${crypto.randomUUID()}`;
	await page.goto('/app/games');
	await page.evaluate(async (name) => {
		const source = await fetch(
			'/app/api/dev-projects?operation=read&path=pixi-play-single-card/game.json'
		);
		if (!source.ok) throw new Error(await source.text());
		const target = new URL('/app/api/dev-projects', location.origin);
		target.searchParams.set('operation', 'write');
		target.searchParams.set('path', `${name}/game.json`);
		const written = await fetch(target, { method: 'POST', body: await source.blob() });
		if (!written.ok) throw new Error(await written.text());
	}, name);

	try {
		await page.goto(`/app/games/${name}`);
		await expect(page.locator('main')).toContainText('Edit Board Game');
		await page.getByLabel('Game Description').fill('Persisted across a worktree project reload');
		await page.getByRole('button', { name: 'Update', exact: true }).click();
		await expect(page.getByText('Game updated successfully!')).toBeVisible();
		await page.reload();
		await expect(page.getByLabel('Game Description')).toHaveValue(
			'Persisted across a worktree project reload'
		);
	} finally {
		await page.goto('/app/games');
		await page.evaluate(async (name) => {
			const target = new URL('/app/api/dev-projects', location.origin);
			target.searchParams.set('path', name);
			const removed = await fetch(target, { method: 'DELETE', headers: { 'X-Recursive': 'true' } });
			if (!removed.ok) throw new Error(await removed.text());
		}, name);
	}
});
