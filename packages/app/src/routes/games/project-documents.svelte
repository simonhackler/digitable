<script lang="ts">
	import { onDestroy, untrack, type Snippet } from 'svelte';
	import type { ProjectSession } from '$lib/collaboration';
	import type { ProjectDependencies } from '$lib/collaboration/dependencies';
	import type { DocumentError } from '$lib/collaboration/required-documents.svelte';
	import { classifyProjectFile } from '$lib/collaboration/project-files';
	import { Button } from '$lib/components/ui/button';
	import * as Dialog from '$lib/components/ui/dialog';
	import { setRouteDocuments } from './context';

	let {
		session,
		dependencies,
		children
	}: {
		session: ProjectSession;
		dependencies: ProjectDependencies;
		children: Snippet;
	} = $props();
	// The layout keys this boundary by session and route dependencies.
	const scope = untrack(() => session.documents.observe(dependencies));
	const blocked = $derived(scope.errors.length > 0);
	let resolved: object;
	setRouteDocuments(() => resolved);
	let selected = $state<DocumentError | null>(null);
	let restoring = $state(false);
	let restoreError = $state('');
	onDestroy(scope.destroy);

	// A recovered snapshot must be captured again before mounting the page.
	let pending = $derived(blocked ? undefined : load());
	function load(): Promise<void> {
		const request = untrack(() => session.require(dependencies)).then((documents) => {
			if (pending === request) resolved = documents;
		});
		return request;
	}

	async function restore() {
		if (!selected || restoring) return;
		restoring = true;
		restoreError = '';
		const result = await session.restoreFile(selected);
		restoring = false;
		if (result.error) {
			restoreError = result.error.message;
			return;
		}
		selected = null;
	}
</script>

{#if blocked}
	<section class="mx-auto max-w-2xl space-y-4 p-6" aria-labelledby="document-errors-title">
		<h1 id="document-errors-title" class="text-xl font-semibold">Required files need attention</h1>
		<p class="text-muted-foreground text-sm">
			Fix these files to continue. This page will recover automatically when they are valid.
		</p>
		<ul class="space-y-3">
			{#each scope.errors as error (error.path)}
				{@const kind = classifyProjectFile(error.path)?.kind}
				<li class="rounded-lg border p-4">
					<h2 class="font-medium break-all">{error.path}</h2>
					<p role="alert" class="text-destructive mt-2 text-sm">{error.message}</p>
					{#if kind && session.documents.get(error.path, kind).canRestore}
						<Button
							class="mt-3"
							variant="outline"
							aria-label={`Restore ${error.path}`}
							onclick={() => {
								selected = error;
								restoreError = '';
							}}>Restore last valid version</Button
						>
					{/if}
				</li>
			{/each}
		</ul>
		<Button variant="outline" onclick={() => session.require(dependencies)}>Retry files</Button>
	</section>
{:else if pending}
	{#await pending}
		<p role="status" class="text-muted-foreground p-6 text-sm">Loading page...</p>
	{:then}
		<svelte:boundary>
			{#snippet pending()}<p role="status" class="text-muted-foreground p-6 text-sm">
					Loading page...
				</p>{/snippet}
			{#snippet failed(error, reset)}
				<div class="space-y-3 p-6">
					<p role="alert">{error instanceof Error ? error.message : 'Could not load this page.'}</p>
					<Button onclick={reset}>Retry</Button>
				</div>
			{/snippet}
			{@render children()}
		</svelte:boundary>
	{:catch error}
		<div class="space-y-3 p-6">
			<p role="alert">{error instanceof Error ? error.message : String(error)}</p>
			<Button onclick={() => (pending = load())}>Retry</Button>
		</div>
	{/await}
{/if}

<Dialog.Root
	open={selected !== null}
	onOpenChange={(open) => {
		if (!open && !restoring) selected = null;
	}}
>
	<Dialog.Content>
		<Dialog.Header>
			<Dialog.Title>Restore last valid version?</Dialog.Title>
			<Dialog.Description
				>This will replace the contents of {selected?.path} with its last valid document, including accepted
				collaborative edits.</Dialog.Description
			>
		</Dialog.Header>
		{#if restoreError}<p role="alert" class="text-destructive text-sm">{restoreError}</p>{/if}
		<Dialog.Footer>
			<Button variant="outline" disabled={restoring} onclick={() => (selected = null)}
				>Cancel</Button
			>
			<Button disabled={restoring} onclick={restore}
				>{restoring ? 'Restoring...' : 'Restore file'}</Button
			>
		</Dialog.Footer>
	</Dialog.Content>
</Dialog.Root>
