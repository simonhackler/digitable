<script lang="ts">
	import { resolve } from '$app/paths';
	import { projectAccess, type ProjectAccess, type ProjectSession } from '$lib/collaboration';
	import { Button } from '$lib/components/ui/button';
	import Input from '$lib/components/ui/input/input.svelte';
	import * as Popover from '$lib/components/ui/popover';
	import * as Sidebar from '$lib/components/ui/sidebar';
	import Check from '@lucide/svelte/icons/check';
	import Copy from '@lucide/svelte/icons/copy';
	import Share2 from '@lucide/svelte/icons/share-2';
	import { Ok, tryAsync } from 'wellcrafted/result';

	let { session }: { session: ProjectSession } = $props();
	let copied = $state(false);
	let copyError = $state('');
	let access = $state.raw<ProjectAccess>();
	let invitation = $state('');
	let busy = $state(false);

	async function update(
		action: 'status' | 'enable' | 'invite' | 'remove' | 'disable',
		memberId?: string
	) {
		if (busy) return;
		busy = true;
		copyError = '';
		copied = false;
		invitation = '';
		try {
			if (action === 'invite' || action === 'enable') {
				const result = await session.sync();
				if (result.error) throw result.error;
			}
			access =
				action === 'enable' || action === 'disable'
					? await session.setCloud(action === 'enable')
					: await projectAccess({ action, historyUrl: session.historyUrl, memberId });
			if (access.invitation) {
				const url = new URL(resolve('/games/join'), window.location.href);
				url.hash = access.invitation;
				invitation = url.href;
			}
		} catch (cause) {
			copyError = cause instanceof Error ? cause.message : 'Could not update project access.';
		} finally {
			busy = false;
		}
	}

	async function copyInvitation() {
		copyError = '';
		const result = await tryAsync({
			try: async () => {
				await navigator.clipboard.writeText(invitation);
				return true;
			},
			catch: () => Ok(false)
		});
		copied = result.data;
		if (!copied) copyError = 'Could not copy the sharing link.';
	}
</script>

<Sidebar.Menu>
	<Sidebar.MenuItem>
		<Popover.Root
			onOpenChange={(open) => {
				if (open) void update('status');
			}}
		>
			<Popover.Trigger>
				{#snippet child({ props })}
					<Sidebar.MenuButton {...props} tooltipContent="Share project">
						<Share2 />
						<span>Share project</span>
					</Sidebar.MenuButton>
				{/snippet}
			</Popover.Trigger>
			<Popover.Content align="start" class="w-96 space-y-3">
				<h2 class="font-medium">Share this project</h2>
				{#if access?.role === 'local'}
					<p class="text-muted-foreground text-sm">
						This project is local. Enable cloud sync to upload its files and history to your
						account.
					</p>
					<Button disabled={busy} onclick={() => update('enable')}>Enable cloud sync</Button>
				{:else if access?.role === 'editor'}
					<p class="text-muted-foreground text-sm">
						You can edit this project. Only the owner can invite collaborators.
					</p>
				{:else if access?.role === 'owner'}
					{#each access.members as member (member.id)}
						<div class="flex items-center justify-between gap-2 text-sm">
							<span>{member.name}</span>
							<Button
								size="sm"
								variant="outline"
								disabled={busy}
								onclick={() => update('remove', member.id)}>Remove</Button
							>
						</div>
					{/each}
					<p class="text-muted-foreground text-sm">
						Invite one signed-in editor to the full project and its history. The link expires in 24
						hours.
					</p>
					<Button disabled={busy} onclick={() => update('invite')}>Create invitation</Button>
					<Button variant="outline" disabled={busy} onclick={() => update('disable')}
						>Stop sharing</Button
					>
					<p class="text-muted-foreground text-xs">
						Stopping sharing disables cloud sync and removes all editors and invitations.
					</p>
				{:else if busy}
					<p role="status">Loading access…</p>
				{/if}
				{#if invitation}
					<label class="space-y-1 text-sm font-medium">
						Project sharing link
						<Input aria-label="Project sharing link" value={invitation} readonly />
					</label>
					<Button type="button" class="w-full" onclick={copyInvitation}>
						{#if copied}<Check />Copied{:else}<Copy />Copy link{/if}
					</Button>
				{/if}
				{#if copyError}<p class="text-destructive text-sm" role="alert">{copyError}</p>{/if}
			</Popover.Content>
		</Popover.Root>
	</Sidebar.MenuItem>
</Sidebar.Menu>
