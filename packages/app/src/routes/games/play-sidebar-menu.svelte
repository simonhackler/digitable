<script lang="ts">
	import { resolve } from '$app/paths';
	import * as Sidebar from '$lib/components/ui/sidebar/index.js';
	import ClipboardList from '@lucide/svelte/icons/clipboard-list';
	import Play from '@lucide/svelte/icons/play';
	import Workflow from '@lucide/svelte/icons/workflow';
	import SlidersHorizontal from '@lucide/svelte/icons/sliders-horizontal';
	import type { Game } from './types.js';
	import { peersOnProjectPages, type RemotePresenceState } from '$lib/collaboration';
	import SidebarPresenceAvatars from './sidebar-presence-avatars.svelte';
	import { page } from '$app/state';
	import { projectViewSearch } from './project-view-url';

	let { activeGame, peers }: { activeGame: Game | null; peers: RemotePresenceState[] } = $props();

	const links = [
		{ path: 'setup', label: 'Setup', icon: SlidersHorizontal },
		{ path: 'code-flow', label: 'Code Flow', icon: Workflow },
		{ path: 'play', label: 'Local Test', icon: Play },
		{ path: 'playtests', label: 'Playtests', icon: ClipboardList }
	] as const;
	const search = $derived(projectViewSearch(page.url));
</script>

<Sidebar.Group>
	<Sidebar.GroupLabel>Play</Sidebar.GroupLabel>
	<Sidebar.Menu>
		{#each links as { path, label, icon: Icon } (path)}
			{@const route = `/games/[gameName]/${path}`}
			<Sidebar.MenuItem>
				<Sidebar.MenuButton tooltipContent={label} isActive={page.route.id === route}>
					{#snippet child({ props })}
						<a href="{resolve(`/games/${activeGame?.name}/${path}`)}{search}" {...props}>
							<Icon />
							<span>{label}</span>
							<SidebarPresenceAvatars
								peers={peersOnProjectPages(peers, route, { gameName: activeGame?.name })}
								pageLabel={label}
								class="ml-auto"
							/>
						</a>
					{/snippet}
				</Sidebar.MenuButton>
			</Sidebar.MenuItem>
		{/each}
	</Sidebar.Menu>
</Sidebar.Group>
