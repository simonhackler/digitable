<script lang="ts">
	import { page } from '$app/state';
	import { untrack } from 'svelte';
	import { Button } from '$lib/components/ui/button';
	import PlaySurface from '$lib/play/PlaySurface.svelte';
	import { requireParam } from '$lib/utils/assert';
	import { getActiveProjectContext, getRouteDocuments } from '../../context';
	import { projectViewHref } from '../../project-view-url';
	import GameTopBar from '../../game-top-bar.svelte';

	const projectName = $derived(requireParam('gameName'));
	const e2e = $derived(page.url.searchParams.has('e2e'));
	const { snapshot } = getRouteDocuments<import('./$types').PageData['projectNeeds']>();
	const { playtest } = getActiveProjectContext();
	const rules = $derived(page.url.searchParams.has('rules'));
	const flow = $derived(
		projectViewHref(`/games/${projectName}/code-flow` + (e2e ? '?e2e=1' : ''), page.url)
	);
	const table = $derived(`/games/${projectName}/play` + (e2e ? '?e2e=1' : ''));
	const changed = $derived(playtest.changed(snapshot));
	let continuing = $state(false);
	let count = $state<number>();
	const info = $derived.by(() => {
		const seat = playtest.connection?.state.seats.get(playtest.seat);
		if (!seat || playtest.revision < 0) return;
		return { phase: seat.phase, turn: seat.turn, stage: seat.stage, finished: seat.finished };
	});

	$effect(() => {
		if (!rules) return;
		untrack(() => {
			if (playtest.handoff || playtest.busy) return;
			if (!playtest.running) void playtest.start(snapshot, projectName);
		});
	});
</script>

<main class="flex h-svh min-h-0 w-full flex-col overflow-hidden">
	{#if rules}
		<GameTopBar>
			<div class="flex items-center gap-2 overflow-x-auto text-sm whitespace-nowrap">
				<Button size="sm" variant="outline" href={flow}>Edit rules</Button>
				<Button size="sm" variant="ghost" href={projectViewHref(table, page.url)}>Freeform</Button>
				{#if info && !playtest.handoff}
					<span
						>{info.finished ? 'Game over' : `Turn ${info.turn}`} · {info.phase} {info.stage}</span
					>
				{/if}
				{#if !playtest.handoff}
					<select
						class="rounded-md border p-1"
						aria-label="Seat mode"
						disabled={playtest.busy}
						bind:value={
							() => playtest.mode,
							(mode) => {
								playtest.mode = mode;
								playtest.followTurn();
							}
						}
					>
						<option value="auto">Auto switch</option>
						<option value="manual">Designer</option>
						<option value="private">Pass and play</option>
					</select>
					{#if playtest.connection}
						{@const state = playtest.connection.state}
						<select
							aria-label="Playing as"
							class="rounded-md border p-1"
							value={playtest.seat}
							disabled={playtest.busy ||
								(playtest.mode !== 'manual' && !(info?.finished && playtest.mode === 'private'))}
							onchange={(event) => void playtest.switchTo(event.currentTarget.value)}
						>
							{#each state.players as [id, player] (id)}
								<option value={id}>{player.name}</option>
							{/each}
						</select>
						{#if state.maxPlayers > state.minPlayers}
							<select
								aria-label="Players on restart"
								class="rounded-md border p-1"
								value={count ?? state.players.size}
								disabled={playtest.busy}
								onchange={(event) => (count = Number(event.currentTarget.value))}
							>
								{#each Array(Math.min(32, state.maxPlayers - state.minPlayers + 1)) as _, index (index)}
									<option value={state.minPlayers + index}
										>{state.minPlayers + index} players</option
									>
								{/each}
							</select>
						{/if}
					{/if}
				{/if}
				<Button
					size="sm"
					variant="outline"
					disabled={playtest.busy}
					onclick={() => {
						continuing = false;
						const players = count ?? playtest.connection?.state.players.size;
						count = undefined;
						void playtest.start(snapshot, projectName, players);
					}}>Restart</Button
				>
				<Button size="sm" variant="ghost" href={flow} onclick={() => playtest.end()}
					>End game</Button
				>
			</div>
		</GameTopBar>
	{:else}
		<GameTopBar title="Freeform">
			{#if playtest.running || snapshot.member('code-flow', 'game.ts')}
				<Button
					size="sm"
					variant="outline"
					href={projectViewHref(table + (e2e ? '&' : '?') + 'rules=1', page.url)}
				>
					{playtest.running ? 'Resume game' : 'Play game'}
				</Button>
			{/if}
		</GameTopBar>
	{/if}
	<div class="relative min-h-0 flex-1 overflow-hidden">
		{#if !rules}
			<PlaySurface {projectName} {snapshot} {e2e} />
		{:else if playtest.error}
			<p class="text-destructive p-6" role="alert">{playtest.error}</p>
		{:else if changed && !continuing}
			<div class="flex h-full flex-col items-center justify-center gap-4">
				<p>
					The rules or table changed. Continue with the running version or restart with your edits.
				</p>
				<Button onclick={() => (continuing = true)}>Continue game</Button>
			</div>
		{:else if playtest.connection && playtest.layout}
			{#key playtest.connection}
				<!-- Keep WebGL rendering under the opaque cover. Hiding the canvas
				     stalls the first frame when Chromium makes it visible again. -->
				<div
					class="absolute inset-0 isolate"
					aria-hidden={!!playtest.handoff}
					inert={!!playtest.handoff || playtest.busy}
				>
					<PlaySurface
						{projectName}
						{e2e}
						locked={playtest.busy || !!playtest.handoff}
						rulesLayout={playtest.layout}
						roomConnection={{ kind: 'localRules', connection: playtest.connection }}
					/>
				</div>
				{#if playtest.handoff}
					<div
						class="bg-background absolute inset-0 z-10 flex flex-col items-center justify-center gap-4"
					>
						<p>Pass the device to Player {Number(playtest.handoff) + 1}</p>
						<Button disabled={playtest.busy} onclick={() => playtest.confirm()}>Show my hand</Button
						>
					</div>
				{/if}
			{/key}
		{:else}
			<p role="status" class="p-6">Preparing table…</p>
		{/if}
	</div>
</main>
