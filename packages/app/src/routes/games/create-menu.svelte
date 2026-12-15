<script lang="ts">
	/* eslint-disable svelte/no-navigation-without-resolve -- projectViewHref preserves query parameters on resolved paths. */
	import * as DropdownMenu from '$lib/components/ui/dropdown-menu/index.js';
	import { resolve } from '$app/paths';
	import * as Collapsible from '$lib/components/ui/collapsible/index.js';
	import * as Sidebar from '$lib/components/ui/sidebar/index.js';
	import Ellipsis from '@lucide/svelte/icons/ellipsis';
	import Layers from '@lucide/svelte/icons/layers';
	import LayoutTemplate from '@lucide/svelte/icons/layout-template';
	import Table2 from '@lucide/svelte/icons/table-2';
	import TextCursorInput from '@lucide/svelte/icons/text-cursor-input';
	import Trash2 from '@lucide/svelte/icons/trash-2';
	import ChevronRightIcon from '@lucide/svelte/icons/chevron-right';
	import type { ComponentFileStructure, Game } from './types.js';
	import RenameDeckDialog from './rename-deck-dialog.svelte';
	import { goto } from '$app/navigation';
	import BookOpenText from '@lucide/svelte/icons/book-open-text';
	import {
		peersOnProjectPages,
		type ProjectSession,
		type RemotePresenceState
	} from '$lib/collaboration';
	import SidebarPresenceAvatars from './sidebar-presence-avatars.svelte';
	import { page } from '$app/state';
	import { projectViewHref } from './project-view-url';
	import { untrack } from 'svelte';
	import { assert } from '$lib/utils/assert';

	let {
		activeGame,
		projectSession: session,
		peers
	}: {
		activeGame: Game | null;
		projectSession: ProjectSession;
		peers: RemotePresenceState[];
	} = $props();
	// The parent keys this component by session. Portalled content must retain
	// that session rather than reading the parent's nullable loading state.
	const projectSession = untrack(() => session);
	let decksOpen = $state(false);
	let deleting = $state(false);
	assert(projectSession, 'Deck menus require an open project session.');

	function pagePeers(routeIds: string | string[], deckName?: string): RemotePresenceState[] {
		return peersOnProjectPages(peers, routeIds, {
			gameName: activeGame?.name,
			deckName
		});
	}

	async function deleteDeck(projectName: string, component: ComponentFileStructure) {
		if (deleting) return;
		deleting = true;
		const removed = await projectSession.deleteComponent(component.name);
		deleting = false;
		if (removed.error) {
			console.error(removed.error);
			return;
		}
		const target = resolve(`/games/${projectName}`);
		if (page.url.pathname !== target) await goto(target);
	}
</script>

<Sidebar.Group>
	<Sidebar.GroupLabel>Create</Sidebar.GroupLabel>
	<Sidebar.Menu>
		<Sidebar.MenuItem>
			<Sidebar.MenuButton tooltipContent="Rules">
				{#snippet child({ props })}
					<a
						href={projectViewHref(resolve(`/games/${activeGame?.name}/rules`), page.url)}
						{...props}
					>
						<BookOpenText />
						<span>Rules</span>
						<SidebarPresenceAvatars
							peers={pagePeers('/games/[gameName]/rules')}
							pageLabel="Rules"
							class="ml-auto"
						/>
					</a>
				{/snippet}
			</Sidebar.MenuButton>
		</Sidebar.MenuItem>
		<Collapsible.Root class="group/collapsible" bind:open={decksOpen}>
			<Sidebar.MenuItem>
				<Collapsible.Trigger>
					{#snippet child({ props })}
						<Sidebar.MenuButton {...props} tooltipContent="d">
							<Layers />
							<span>Decks</span>
							<ChevronRightIcon
								class="ml-auto transition-transform duration-200 group-data-[state=open]/collapsible:rotate-90"
							/>
						</Sidebar.MenuButton>
					{/snippet}
				</Collapsible.Trigger>
				<Collapsible.Content>
					<Sidebar.MenuSub>
						{#if decksOpen && projectSession.canEditStructure}
							<Sidebar.MenuSubItem>
								{#await import('./new-deck-dialog.svelte') then { default: NewDeckDialog }}
									<NewDeckDialog {activeGame} {projectSession} />
								{/await}
							</Sidebar.MenuSubItem>
						{/if}
						{#each activeGame?.decks ?? [] as deck (deck.name)}
							<Sidebar.MenuSubItem>
								<Sidebar.MenuSubButton>
									{#snippet child({ props })}
										<a
											href={projectViewHref(
												resolve(`/games/${activeGame?.name}/decks/${deck.name}/editor`),
												page.url
											)}
											{...props}
										>
											<span class="text-muted-foreground min-w-0 flex-1 truncate">{deck.name}</span>
											<SidebarPresenceAvatars
												peers={pagePeers(
													[
														'/games/[gameName]/decks/[deckName]/editor',
														'/games/[gameName]/decks/[deckName]/data'
													],
													deck.name
												)}
												pageLabel={deck.name}
												class="mr-5"
											/>
										</a>
									{/snippet}
								</Sidebar.MenuSubButton>
								<DropdownMenu.Root>
									<DropdownMenu.Trigger disabled={deleting}>
										{#snippet child({ props })}
											<Sidebar.MenuAction
												{...props}
												class="data-[state=open]:bg-accent rounded-sm opacity-0 group-hover/menu-sub-item:opacity-100 data-[state=open]:opacity-100"
											>
												<Ellipsis />
												<span class="sr-only">More for {deck.name}</span>
											</Sidebar.MenuAction>
										{/snippet}
									</DropdownMenu.Trigger>
									<DropdownMenu.Content class="w-24 rounded-lg">
										{@const path = `/games/${projectSession.name}/decks/${deck.name}`}
										{/* @ts-expect-error paths*/ null}
										<DropdownMenu.Item
											onSelect={() => goto(projectViewHref(resolve(`${path}/editor`), page.url))}
											class="flex w-full justify-start gap-2"
										>
											<LayoutTemplate />
											<span>Layout</span>
										</DropdownMenu.Item>
										{/* @ts-expect-error paths*/ null}
										<DropdownMenu.Item
											onSelect={() => goto(projectViewHref(resolve(`${path}/data`), page.url))}
											class="flex w-full justify-start gap-2"
										>
											<Table2 />
											<span>Spreadsheet</span>
										</DropdownMenu.Item>
										{#if projectSession.canEditStructure}
											<RenameDeckDialog {projectSession} {deck}>
												{#snippet trigger({ props })}
													<DropdownMenu.Item
														{...props}
														onSelect={(event) => event.preventDefault()}
														class="flex w-full justify-start gap-2"
													>
														<TextCursorInput />
														<span>Rename</span>
													</DropdownMenu.Item>
												{/snippet}
											</RenameDeckDialog>
											<DropdownMenu.Separator />
											<DropdownMenu.Item
												variant="destructive"
												onSelect={() => deleteDeck(projectSession.name, deck)}
												class="flex w-full justify-start gap-2"
											>
												<Trash2 />
												<span>Delete</span>
											</DropdownMenu.Item>
										{/if}
									</DropdownMenu.Content>
								</DropdownMenu.Root>
							</Sidebar.MenuSubItem>
						{/each}
					</Sidebar.MenuSub>
				</Collapsible.Content>
			</Sidebar.MenuItem>
		</Collapsible.Root>
	</Sidebar.Menu>
</Sidebar.Group>
