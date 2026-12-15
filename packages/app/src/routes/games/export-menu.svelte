<script lang="ts">
	/* eslint-disable svelte/no-navigation-without-resolve -- projectViewHref preserves query parameters on resolved paths. */
	import { resolve } from '$app/paths';
	import * as Collapsible from '$lib/components/ui/collapsible/index.js';
	import * as Sidebar from '$lib/components/ui/sidebar/index.js';
	import Download from '@lucide/svelte/icons/download';
	import Gamepad2 from '@lucide/svelte/icons/gamepad-2';
	import Printer from '@lucide/svelte/icons/printer';
	import ChevronRightIcon from '@lucide/svelte/icons/chevron-right';
	import type { Game } from './types.js';
	import { peersOnProjectPages, type RemotePresenceState } from '$lib/collaboration';
	import SidebarPresenceAvatars from './sidebar-presence-avatars.svelte';
	import { page } from '$app/state';
	import { projectViewHref } from './project-view-url';

	let { activeGame, peers }: { activeGame: Game | null; peers: RemotePresenceState[] } = $props();

	function pagePeers(routeId: string): RemotePresenceState[] {
		return peersOnProjectPages(peers, routeId, { gameName: activeGame?.name });
	}
</script>

<Sidebar.Group>
	<Sidebar.GroupLabel>Actions</Sidebar.GroupLabel>
	<Sidebar.Menu>
		<Collapsible.Root class="group/collapsible">
			<Sidebar.MenuItem>
				<Collapsible.Trigger>
					{#snippet child({ props })}
						<Sidebar.MenuButton {...props} tooltipContent="Export options">
							<Download />
							<span>Export</span>
							<ChevronRightIcon
								class="ml-auto transition-transform duration-200 group-data-[state=open]/collapsible:rotate-90"
							/>
						</Sidebar.MenuButton>
					{/snippet}
				</Collapsible.Trigger>
				<Collapsible.Content>
					<Sidebar.MenuSub>
						<Sidebar.MenuSubItem>
							<Sidebar.MenuSubButton>
								{#snippet child({ props })}
									<a
										href={projectViewHref(
											resolve(`/games/${activeGame?.name}/export/tts`),
											page.url
										)}
										{...props}
									>
										<Gamepad2 class="mr-2 h-4 w-4" />
										<span class="flex-1">TTS</span>
										<SidebarPresenceAvatars
											peers={pagePeers('/games/[gameName]/export/tts')}
											pageLabel="TTS"
										/>
									</a>
								{/snippet}
							</Sidebar.MenuSubButton>
						</Sidebar.MenuSubItem>
						<Sidebar.MenuSubItem>
							<Sidebar.MenuSubButton>
								{#snippet child({ props })}
									<a
										href={projectViewHref(
											resolve(`/games/${activeGame?.name}/export/paper`),
											page.url
										)}
										{...props}
									>
										<Printer class="mr-2 h-4 w-4" />
										<span class="flex-1">Paper</span>
										<SidebarPresenceAvatars
											peers={pagePeers('/games/[gameName]/export/paper')}
											pageLabel="Paper"
										/>
									</a>
								{/snippet}
							</Sidebar.MenuSubButton>
						</Sidebar.MenuSubItem>
					</Sidebar.MenuSub>
				</Collapsible.Content>
			</Sidebar.MenuItem>
		</Collapsible.Root>
	</Sidebar.Menu>
</Sidebar.Group>
