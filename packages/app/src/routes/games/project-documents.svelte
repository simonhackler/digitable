<script lang="ts">
	import { onDestroy, untrack, type Snippet } from 'svelte';
	import type { ProjectSession } from '$lib/collaboration';
	import type { ProjectDependencies } from '$lib/collaboration/dependencies';
	import type { DocumentError } from '$lib/collaboration/required-documents.svelte';
	import { classifyProjectFile } from '$lib/collaboration/project-files';
	import { Button } from '$lib/components/ui/button';
	import * as Dialog from '$lib/components/ui/dialog';

	let {
		session,
		dependencies,
		children
	}: {
		session: ProjectSession;
		dependencies: ProjectDependencies;
		children: Snippet;
	} = $props();
	// The scope survives editor mounts and follows the route's declared dependencies.
	const scope = untrack(() => session.documents.observe(dependencies));
	let ready = $state(false);
	let failure = $state('');
	let selected = $state<DocumentError | null>(null);
	let restoring = $state(false);
	let restoreError = $state('');
	let destroyed = false;
	let generation = 0;

	async function load() {
		const current = ++generation;
		failure = '';
		await session.require(dependencies).then(
			() => {
				if (!destroyed && generation === current) ready = true;
			},
			(cause: unknown) => {
				if (!destroyed && generation === current)
					failure = cause instanceof Error ? cause.message : String(cause);
			}
		);
	}
	$effect(() => {
		const next = dependencies;
		untrack(() => {
			scope.update(next);
			void load();
		});
	});
	onDestroy(() => {
		destroyed = true;
		scope.destroy();
	});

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

{#if scope.errors.length}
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
		<Button variant="outline" onclick={load}>Retry files</Button>
	</section>
{:else if failure}
	<div class="space-y-3 p-6">
		<p role="alert">{failure}</p>
		<Button onclick={load}>Retry</Button>
	</div>
{:else if !ready}
	<p role="status" class="text-muted-foreground p-6 text-sm">Loading page...</p>
{:else}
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
