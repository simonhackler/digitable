<script lang="ts">
	import { browser } from '$app/environment';
	import { goto } from '$app/navigation';
	import { resolve } from '$app/paths';
	import { page } from '$app/state';
	import {
		parseProjectInvitation,
		projectAccess,
		readPendingJoin,
		readProjectConfig
	} from '$lib/collaboration';
	import { parseFsPath, type FsEntry } from '$lib/components/file-browser/adapters/adapter';
	import { Button } from '$lib/components/ui/button';
	import Input from '$lib/components/ui/input/input.svelte';
	import { onMount } from 'svelte';
	import { Ok, tryAsync } from 'wellcrafted/result';
	import GameTopBar from '../game-top-bar.svelte';
	import { getFileSystemContext, getStartProject } from '../context';

	const fileSystem = getFileSystemContext();
	const startProject = getStartProject();
	let invitationInput = $state('');
	let folderName = $state('shared-project');
	let errorMessage = $state('');
	let joining = $state(false);
	const invitation = $derived(parseProjectInvitation(invitationInput));
	let accepted:
		| { token: string; historyUrl: import('@automerge/automerge-repo').AutomergeUrl }
		| undefined;
	const signInHref = $derived(
		browser ? `/sign-in?next=${encodeURIComponent(window.location.pathname)}` : '/sign-in'
	);

	onMount(() => {
		invitationInput = window.location.hash || sessionStorage.getItem('project-invitation') || '';
		sessionStorage.removeItem('project-invitation');
		const parsed = parseProjectInvitation(invitationInput);
		if (parsed) folderName = `shared-${parsed.slice(0, 8)}`;
	});

	async function localProject(historyUrl: string, entries: FsEntry[]) {
		for (const entry of entries) {
			if (entry.kind !== 'directory') continue;
			const directory = await fileSystem.openDir(entry.name);
			if (directory.error) continue;
			const result = await tryAsync({
				try: () => readProjectConfig(directory.data),
				catch: () => Ok(undefined)
			});
			if (result.data?.historyUrl === historyUrl) return entry.name;
		}
		return undefined;
	}

	async function joinProject() {
		if (joining || !invitation) return;
		errorMessage = '';
		const name = folderName.trim();
		const path = parseFsPath('ensureDir', name);
		if (path.error || path.data.length !== 1 || name.startsWith('.')) {
			errorMessage = path.error?.message ?? 'Use a non-hidden folder name without slashes.';
			return;
		}

		joining = true;
		const entries = await fileSystem.list();
		if (entries.error) {
			errorMessage = entries.error.message;
			joining = false;
			return;
		}
		const token = invitation;
		if (accepted?.token !== token) {
			try {
				accepted = { token, ...(await projectAccess({ action: 'accept', token })) };
			} catch (cause) {
				errorMessage = cause instanceof Error ? cause.message : 'Unable to accept invitation.';
				joining = false;
				return;
			}
		}
		const { historyUrl } = accepted;
		const existingProject = await localProject(historyUrl, entries.data);
		if (existingProject) {
			await goto(resolve(`/games/${existingProject}`));
			return;
		}
		const existing = entries.data.find((entry) => entry.name === name);
		if (existing?.kind === 'file') {
			errorMessage = `A file named "${name}" already exists.`;
			joining = false;
			return;
		}

		const directory = existing ? await fileSystem.openDir(name) : await fileSystem.ensureDir(name);
		if (directory.error) {
			errorMessage = directory.error.message;
			joining = false;
			return;
		}
		if (existing) {
			const config = await readProjectConfig(directory.data);
			const pending = await readPendingJoin(directory.data);
			if (config?.historyUrl !== historyUrl && pending?.historyUrl !== historyUrl) {
				errorMessage = `A project folder named "${name}" already exists.`;
				joining = false;
				return;
			}
		}

		const opened = await startProject(
			name,
			{
				joinHistoryUrl: historyUrl
			},
			() => goto(resolve(`/games/${name}`))
		);
		if (opened.error) {
			errorMessage = opened.error.message;
		}
		joining = false;
	}
</script>

<div class="flex min-h-svh flex-col">
	<GameTopBar title="Join Project" />
	<div class="mx-auto flex w-full max-w-xl flex-1 items-center p-6">
		<section class="border-border bg-background w-full space-y-6 rounded-xl border p-6 shadow-sm">
			<div class="space-y-2">
				<h1 class="text-xl font-semibold">Join Project</h1>
				<p class="text-muted-foreground text-sm">
					Open a shared Automerge project in a new folder in this workspace.
				</p>
			</div>

			{#if !page.data.user}
				<div class="space-y-3">
					<p class="text-sm">Sign in before joining a shared project.</p>
					<Button
						href={signInHref}
						onclick={() => sessionStorage.setItem('project-invitation', invitationInput)}
						>Sign in</Button
					>
				</div>
			{:else}
				<div class="space-y-2">
					<label for="project-invitation" class="text-sm font-medium">Project invitation</label>
					<Input
						id="project-invitation"
						bind:value={invitationInput}
						placeholder="Paste a Digitable sharing link"
						disabled={joining}
					/>
					{#if invitationInput && !invitation}
						<p class="text-destructive text-sm" role="alert">This project invitation is invalid.</p>
					{/if}
				</div>
				<div class="space-y-2">
					<label for="project-folder-name" class="text-sm font-medium">Project folder name</label>
					<Input id="project-folder-name" bind:value={folderName} disabled={joining} />
				</div>
				<p class="text-muted-foreground text-sm">
					Accept this invitation to edit the project and access its complete history.
				</p>
				{#if errorMessage}
					<p class="text-destructive text-sm" role="alert">{errorMessage}</p>
				{/if}
				<Button type="button" disabled={joining || !invitation} onclick={joinProject}>
					{joining ? 'Joining...' : 'Join project'}
				</Button>
			{/if}
		</section>
	</div>
</div>
