<script lang="ts">
	import { onMount } from 'svelte';
	import { EyeOff, RotateCcw, Shuffle } from '@lucide/svelte';
	import type { ProjectSession } from '$lib/collaboration';
	import { play, prepare, type Command, type Snapshot } from '$lib/code-flow/sandbox';
	import { Badge } from '$lib/components/ui/badge';
	import { Button } from '$lib/components/ui/button';
	import { Checkbox } from '$lib/components/ui/checkbox';
	import * as Dialog from '$lib/components/ui/dialog';
	import { Input } from '$lib/components/ui/input';
	import { Label } from '$lib/components/ui/label';

	let {
		source,
		needsReview,
		close,
		session,
		gameName
	}: {
		source: string;
		needsReview: boolean;
		close: () => void;
		session: ProjectSession;
		gameName: string;
	} = $props();

	const prefix = $props.id();
	const selectClass =
		'border-input bg-background focus-visible:border-ring focus-visible:ring-ring/50 h-8 min-w-0 rounded-md border px-2 text-sm shadow-xs outline-none focus-visible:ring-3 dark:scheme-dark';
	type Choice = Snapshot['choices'][number];
	let game: ReturnType<typeof play> | undefined;
	let disposed = false;
	let snapshot = $state.raw<Snapshot>();
	let failure = $state('');
	let busy = $state(true);
	let covered = $state(false);
	let conceal = $state(false);
	let playerCount = $state<number>();
	const actions = $derived(snapshot?.choices.flatMap((choice) => choice.options ?? []) ?? []);

	function fail(message: string) {
		failure = message;
		busy = false;
	}

	async function start() {
		game?.stop();
		busy = true;
		failure = '';
		snapshot = undefined;
		const prepared = await prepare(source, session, gameName);
		if (disposed) return;
		if (prepared.error) return fail(prepared.error.message);
		if (!game) conceal = !!prepared.data.preview;
		game = play(
			prepared.data,
			(value) => {
				covered = conceal && value.result === undefined && value.seat !== snapshot?.seat;
				playerCount = value.numPlayers;
				snapshot = value;
				busy = false;
			},
			fail,
			playerCount
		);
	}

	onMount(() => {
		void start();
		return () => {
			disposed = true;
			game?.stop();
		};
	});

	function send(command: Command) {
		if (busy || !game) return;
		busy = true;
		game.send(command);
	}

	function submit(form: HTMLFormElement, choice: Choice) {
		const values = new FormData(form);
		const args = choice.inputs.map(([name, field]) => {
			if (field.type === 'boolean') return values.has(name);
			if (field.type === 'integer' || field.type === 'number') return Number(values.get(name));
			return values.get(name);
		});
		send({ move: choice.name, args });
	}

	// Enumerated bot suggestions don't cover a person's free-text choices.
	function hasForm(choice: Choice) {
		return (
			!choice.options ||
			(choice.options.length > 0 &&
				choice.inputs.some(([, field]) => field.type === 'string' && !field.options))
		);
	}
</script>

<Dialog.Root
	open
	onOpenChange={(open) => {
		if (!open) close();
	}}
>
	<Dialog.Content class="max-h-[90dvh] grid-cols-1 gap-4 overflow-auto p-5 text-sm sm:max-w-3xl">
		<Dialog.Header class="gap-1 pr-6">
			<Dialog.Title>Local playtest</Dialog.Title>
			<Dialog.Description class="truncate">{gameName} · Code Flow</Dialog.Description>
		</Dialog.Header>
		<div class="flex flex-wrap items-center gap-3 border-y py-2">
			{#if snapshot && snapshot.maxPlayers > snapshot.minPlayers}
				{@const min = snapshot.minPlayers}
				{@const counts = Math.min(32, snapshot.maxPlayers - min + 1)}
				<Label for="{prefix}-players">Players</Label>
				<select
					id="{prefix}-players"
					class={selectClass}
					value={playerCount}
					disabled={busy}
					onchange={(e) => {
						playerCount = Number(e.currentTarget.value);
						void start();
					}}
				>
					{#each Array.from({ length: counts }, (_, i) => i + min) as count (count)}
						<option value={count}>{count}</option>
					{/each}
				</select>
			{/if}
			<div class="flex items-center gap-2">
				<Checkbox id="{prefix}-privacy" bind:checked={conceal} disabled={busy} />
				<Label for="{prefix}-privacy" class="text-xs">Hide between seats</Label>
			</div>
			<Button class="ml-auto" variant="outline" size="sm" disabled={busy} onclick={start}>
				<RotateCcw />Restart
			</Button>
		</div>
		{#if needsReview}
			<p role="status" class="bg-muted rounded-md p-3 text-xs">
				Playing the existing rules. Changes marked “Needs review” may not apply yet.
			</p>
		{/if}
		{#if failure}
			<p role="alert" class="text-destructive wrap-anywhere">{failure}</p>
		{:else if snapshot}
			{@const state = snapshot}
			<div class="flex flex-wrap items-center gap-2">
				<Badge>Turn {state.turn}</Badge>
				{#if state.phase}<Badge variant="secondary">{state.phase}</Badge>{/if}
				{#if state.stage}<Badge variant="outline">{state.stage}</Badge>{/if}
			</div>
			{#if covered}
				<div class="grid justify-items-center gap-4 py-12">
					<EyeOff class="text-muted-foreground size-6" />
					<h3 class="text-base font-semibold">Pass to seat {state.seat}</h3>
					<Button onclick={() => (covered = false)}>Show seat {state.seat}</Button>
				</div>
			{:else}
				<div class="grid grid-cols-1 gap-5 sm:grid-cols-2">
					<section class="min-w-0 space-y-3">
						<header class="flex min-h-8 flex-wrap items-center justify-between gap-2">
							{#if state.active.length > 1 && state.result === undefined}
								<select
									aria-label="Active seat"
									class={selectClass}
									value={state.seat}
									disabled={busy}
									onchange={(e) => send({ seat: e.currentTarget.value })}
								>
									{#each state.active as id (id)}<option value={id}>Seat {id}</option>{/each}
								</select>
							{:else}
								<h3 class="font-semibold">Seat {state.seat}</h3>
							{/if}
							{#if actions.length}
								<Button
									variant="ghost"
									size="sm"
									disabled={busy}
									onclick={() =>
										send({ id: actions[Math.floor(Math.random() * actions.length)].id })}
								>
									<Shuffle />Random action
								</Button>
							{/if}
						</header>
						{#if state.rejected}
							<p role="alert" class="text-destructive">Move rejected. Try another choice.</p>
						{/if}
						{#if state.result !== undefined}
							<h3 class="font-semibold">Game over</h3>
							<pre class="text-xs wrap-anywhere whitespace-pre-wrap">{state.result}</pre>
						{:else}
							{#key state}
								<div class="grid max-h-[50dvh] grid-cols-1 gap-2 overflow-auto p-1">
									{#each state.choices as choice, i (choice.name)}
										{#if choice.options && !hasForm(choice)}
											{#each choice.options as option (option.id)}
												<Button
													variant="outline"
													class="h-auto min-h-9 justify-between gap-3 py-2 text-left wrap-anywhere whitespace-normal"
													disabled={busy}
													onclick={() => send({ id: option.id })}
												>
													{choice.label}
													{#if option.label}<span class="text-muted-foreground">{option.label}</span
														>{/if}
												</Button>
											{/each}
										{:else}
											<form
												class="grid grid-cols-1 gap-2"
												onsubmit={(e) => {
													e.preventDefault();
													submit(e.currentTarget, choice);
												}}
											>
												{#each choice.inputs as [name, field], j (name)}
													{@const id = `${prefix}-${i}-${j}`}
													<div
														class={field.type === 'boolean'
															? 'flex items-center gap-2'
															: 'grid gap-1.5'}
													>
														<Label for={id} class="text-xs">{field.label || name}</Label>
														{#if field.type === 'boolean'}
															<Checkbox {id} {name} />
														{:else if field.options}
															<select class={selectClass} {id} {name} required>
																{#each field.options as option (option)}<option>{option}</option
																	>{/each}
															</select>
														{:else if field.type === 'number' || field.type === 'integer'}
															<Input
																type="number"
																{id}
																{name}
																min={field.min}
																max={field.max}
																step={field.type === 'integer' ? 1 : 'any'}
																required
															/>
														{:else}
															<Input {name} {id} placeholder={field.source ?? ''} required />
														{/if}
													</div>
												{/each}
												<Button type="submit" disabled={busy}>{choice.label}</Button>
											</form>
										{/if}
									{/each}
									{#if !actions.length && !state.choices.some(hasForm)}
										<p class="text-muted-foreground">No available actions.</p>
									{/if}
								</div>
							{/key}
						{/if}
					</section>
					<section class="min-w-0 space-y-3">
						<h3 class="flex min-h-8 items-center font-semibold">Player view · seat {state.seat}</h3>
						<pre
							class="bg-muted max-h-[50dvh] overflow-auto rounded-lg p-3 text-xs leading-relaxed wrap-anywhere whitespace-pre-wrap">{state.view}</pre>
					</section>
				</div>
			{/if}
		{:else}
			<p role="status" class="text-muted-foreground py-8 text-center">Starting boardgame.io…</p>
		{/if}
	</Dialog.Content>
</Dialog.Root>
