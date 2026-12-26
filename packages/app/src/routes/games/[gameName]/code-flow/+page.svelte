<script lang="ts">
	import { onMount, tick } from 'svelte';
	import { page } from '$app/state';
	import { updateText } from '@automerge/automerge-repo';
	import { Err, tryAsync, trySync } from 'wellcrafted/result';
	import {
		CheckCheck,
		ChevronRight,
		CodeXml,
		Download,
		FolderOpen,
		Layers,
		PanelRight,
		Play,
		Plus,
		Redo2,
		Undo2,
		Workflow,
		X
	} from '@lucide/svelte';
	import { generateSetup, setupReferences } from '@svg-table/table/setup';
	import { Button } from '$lib/components/ui/button';
	import { Badge } from '$lib/components/ui/badge';
	import { Input } from '$lib/components/ui/input';
	import { Textarea } from '$lib/components/ui/textarea';
	import * as Dialog from '$lib/components/ui/dialog';
	import { requireParam } from '$lib/utils/assert';
	import { analyze, editSource, type Change } from '$lib/code-flow/source';
	import { findNode } from '$lib/code-flow/model';
	import { newGame, pendingRules, western } from '$lib/code-flow/project';
	import { ruleTitle, statusLabels, type RuleKey } from '$lib/code-flow/rules';
	import type { BuilderNode } from '$lib/code-flow/types';
	import Inspector from '$lib/code-flow/Inspector.svelte';
	import Canvas from '$lib/code-flow/Canvas.svelte';
	import { getActiveProjectContext, getActiveProjectState, getRouteDocuments } from '../../context';
	import { projectViewHref } from '../../project-view-url';
	import GameTopBar from '../../game-top-bar.svelte';
	import { svgToTable } from '../setup/table';

	const gameName = requireParam('gameName');
	const { session, playtest } = getActiveProjectContext();
	const projectState = getActiveProjectState();
	const docs = getRouteDocuments<import('./$types').PageData['projectNeeds']>();
	const saved = $derived(docs.game.document?.content);
	const source = $derived(saved ?? '');
	const setup = $derived(
		trySync({
			try: () => {
				if (!docs.table.svg) return;
				const table = svgToTable(docs.table.svg);
				return { table, references: setupReferences(table) };
			},
			catch: (cause) => Err(String(cause))
		})
	);
	const readonly = session.readOnly;
	const status = $derived(
		readonly
			? 'Read only'
			: projectState.reconciliation.state === 'syncing'
				? 'Saving'
				: saved === undefined
					? ''
					: 'Saved'
	);
	let busy = $state(false);
	let issue = $state('');
	let panel = $state<'inspect' | 'check' | 'setup' | null>(
		window.innerWidth > 900 ? 'inspect' : null
	);
	let selection = $state('');
	let siblings = $state.raw<string[]>([]);
	let phaseId = $state('');
	let collapsed = $state.raw<string[]>([]);
	let playing = $state(false);
	let checking = $state(false);
	let checked = $state.raw<{ source: string; svg: string; messages: string[] }>();
	const diagnostics = $derived(
		checked?.source === source && checked.svg === docs.table.svg ? checked.messages : undefined
	);
	let modal = $state.raw<
		| { type: 'add'; kind: 'stage' | 'phase' | 'move'; parent: string; version: string }
		| { type: 'rule'; id: string; field: RuleKey; version: string }
		| { type: 'source'; version: string }
	>();
	let text = $state('');
	let fileInput: HTMLInputElement;
	let history = $state.raw<string[]>([]);
	let cursor = $state(0);
	// A remote edit invalidates the local undo chain. Never undo someone else's work.
	const current = $derived(history[cursor] === source);
	const analysis = $derived(
		trySync({ try: () => analyze(source), catch: (cause) => Err(String(cause)) })
	);
	const flow = $derived(analysis.data);
	const root = $derived(flow?.project.nodes.find((n) => n.kind === 'game'));
	const phases = $derived(flow?.project.nodes.filter((n) => n.kind === 'phase') ?? []);
	const phase = $derived(phases.find((n) => n.id === phaseId));
	const selected = $derived(flow?.elements[selection] ? selection : (root?.id ?? ''));
	const pending = $derived(flow ? pendingRules(flow) : []);
	const missing = $derived(pending.some((rule) => rule.status === 'missing'));
	const problems = $derived(
		pending.length + (flow?.issues.length ?? 0) + (diagnostics?.length ?? 0)
	);

	onMount(() => {
		if (!readonly && saved === undefined && gameName === 'western-cards') void create(western);
	});

	async function create(content: string) {
		if (readonly || busy || saved !== undefined) return;
		busy = true;
		const result = await session.put({ path: 'game.ts', data: content });
		issue = result.error?.message ?? '';
		busy = false;
	}

	function save(next: string, index?: number) {
		if (readonly || saved === undefined || next === source) return;
		const before = source;
		const chain = current ? history.slice(0, cursor + 1) : [before];
		const result = trySync({
			try: () =>
				docs.game.change((doc) => {
					if (doc.content !== before) throw new Error('The game changed. Reopen this edit.');
					updateText(doc, ['content'], next);
				}),
			catch: (cause) => Err(String(cause))
		});
		issue = result.error ?? '';
		if (issue) return;
		if (index === undefined) history = [...chain.slice(-49), next];
		cursor = index ?? history.length - 1;
	}

	function navigate(node?: BuilderNode) {
		phaseId = node?.id ?? '';
		selection = phaseId;
		siblings = [];
		issue = '';
		if (panel) panel = window.innerWidth > 900 ? 'inspect' : null;
	}

	function select(id: string, ids?: string[]) {
		selection = id;
		siblings = ids ?? (siblings.includes(id) ? siblings : []);
		panel = 'inspect';
		issue = '';
	}

	function change(id: string, action: Change) {
		if (!flow || readonly) return;
		const before = flow;
		const result = trySync({
			try: () => editSource(source, id, action),
			catch: (cause) => Err(String(cause))
		});
		if (result.error !== null) {
			issue = result.error;
			return;
		}
		save(result.data);
		if (issue) return;
		const owner =
			findNode(before.project, id)?.parentId ??
			before.elements[id]?.sourceId ??
			before.project.edges.find((e) => e.id === id)?.source ??
			'';
		if ('add' in action) {
			const entered = Object.keys(flow.elements).find(
				(k) =>
					(action.add === 'phase' ? flow.elements[k].key === action.key : !before.elements[k]) &&
					(action.add === 'transition'
						? flow.elements[k].event
						: findNode(flow.project, k)?.kind === action.add)
			);
			if (action.add === 'phase') navigate(findNode(flow.project, entered ?? ''));
			collapsed = collapsed.filter((k) => k !== id);
			select(entered ?? id);
		}
		if ('remove' in action) {
			const parent = findNode(flow.project, owner);
			select(parent?.kind === 'turn' ? (parent.parentId ?? '') : owner);
		}
		if ('shift' in action)
			select(
				flow.elements[owner]?.transitionIds?.[(before.elements[id].priority ?? 0) + action.shift] ??
					owner
			);
	}

	function add(kind: 'phase' | 'stage' | 'move', owner?: BuilderNode) {
		if (readonly) return;
		issue = '';
		text = '';
		modal = { type: 'add', kind, parent: owner?.id ?? root?.id ?? '', version: source };
	}

	async function editHook(id: string, field: RuleKey) {
		if (!flow) return;
		if (['setup', 'onBegin', 'onMove', 'endIf', 'onEnd', 'next'].includes(field)) {
			text = flow.elements[id].rules[field]?.text ?? '';
			modal = { type: 'rule', id, field, version: source };
			issue = '';
			return;
		}
		select(id);
		await tick();
		document.querySelector<HTMLTextAreaElement>(`aside textarea[data-field="${field}"]`)?.focus();
	}

	function confirm() {
		if (!modal || readonly) return;
		if (source !== modal.version) {
			issue = 'The game changed while you were editing. Reopen this edit.';
			return;
		}
		issue = '';
		if (modal.type === 'add') change(modal.parent, { add: modal.kind, key: text.trim() });
		if (modal.type === 'rule') change(modal.id, { rule: modal.field, text });
		if (modal.type === 'source') {
			save(source.includes('\r\n') ? text.replace(/\r?\n/g, '\r\n') : text);
			if (!issue) navigate();
		}
		if (!issue) modal = undefined;
	}

	async function check() {
		panel = 'check';
		checking = true;
		const version = { source, svg: docs.table.svg };
		const result = await tryAsync({
			try: async () => {
				const { checkSource } = await import('$lib/code-flow/check');
				return checkSource(
					version.source,
					version.svg ? generateSetup(svgToTable(version.svg)) : undefined
				);
			},
			catch: (cause) => Err(String(cause))
		});
		checked = { ...version, messages: result.data ?? [result.error!] };
		checking = false;
	}

	async function open(input: HTMLInputElement) {
		const file = input.files?.[0];
		if (!file || readonly) return;
		const version = source;
		input.value = '';
		const result = await tryAsync({ try: () => file.text(), catch: (cause) => Err(String(cause)) });
		if (result.error !== null) {
			issue = result.error;
			return;
		}
		if (saved === undefined) return create(result.data);
		text = result.data;
		modal = { type: 'source', version };
	}

	function download(name: string, content: string) {
		const link = document.createElement('a');
		link.href = URL.createObjectURL(new Blob([content], { type: 'text/plain;charset=utf-8' }));
		link.download = name;
		link.click();
		URL.revokeObjectURL(link.href);
	}
</script>

<svelte:head><title>Code Flow - {gameName}</title></svelte:head>

<div class="bg-background flex h-dvh min-w-0 flex-col overflow-hidden">
	<GameTopBar
		title="Code Flow"
		{status}
		statusError={projectState.reconciliation.state === 'error'
			? projectState.reconciliation.message
			: null}
	>
		<input
			hidden
			type="file"
			accept=".ts,.mts"
			aria-label="Game file"
			{@attach (input) => {
				fileInput = input;
			}}
			onchange={(e) => open(e.currentTarget)}
		/>
		<div class="flex min-w-0 items-center gap-1 overflow-x-auto">
			<Button
				size="icon-sm"
				variant="ghost"
				title="Open game"
				aria-label="Open game"
				disabled={readonly || busy}
				onclick={() => fileInput.click()}><FolderOpen /></Button
			>
			{#if saved !== undefined}
				<Button
					size="icon-sm"
					variant="ghost"
					title="Download game"
					aria-label="Download game"
					onclick={() => download('game.ts', source)}><Download /></Button
				>
				<Button
					size="icon-sm"
					variant="ghost"
					title="Undo"
					aria-label="Undo"
					disabled={readonly || !current || cursor === 0}
					onclick={() => save(history[cursor - 1], cursor - 1)}><Undo2 /></Button
				>
				<Button
					size="icon-sm"
					variant="ghost"
					title="Redo"
					aria-label="Redo"
					disabled={readonly || !current || cursor >= history.length - 1}
					onclick={() => save(history[cursor + 1], cursor + 1)}><Redo2 /></Button
				>
				<Button
					size="sm"
					variant="ghost"
					aria-label="Game source"
					onclick={() => {
						issue = '';
						text = source;
						modal = { type: 'source', version: source };
					}}><CodeXml /><span class="hidden lg:inline">Source</span></Button
				>
				<Button
					size="sm"
					variant="outline"
					aria-label="Check game"
					disabled={checking}
					onclick={check}
					><CheckCheck />Check{#if problems}<Badge variant="secondary">{problems}</Badge
						>{/if}</Button
				>
				<Button
					size="sm"
					disabled={!root}
					onclick={() => {
						if (missing) panel = 'check';
						else playing = true;
					}}><Play />Preview</Button
				>
				{#if playtest.running || (root && setup.data && !missing)}
					<Button
						size="sm"
						href={projectViewHref(
							`/games/${gameName}/play?rules=1` +
								(page.url.searchParams.has('e2e') ? '&e2e=1' : ''),
							page.url
						)}
					>
						{playtest.running ? 'Resume game' : 'Play game'}
					</Button>
				{/if}
			{/if}
		</div>
	</GameTopBar>
	{#if issue && !modal}<p class="text-destructive border-b px-4 py-2 text-sm" role="alert">
			{issue}
		</p>{/if}
	{#if saved === undefined}
		<section class="m-auto grid max-w-md justify-items-center gap-4 p-6 text-center">
			<Workflow class="text-muted-foreground size-9" />
			<h2 class="text-lg font-semibold">{busy ? 'Opening Code Flow…' : 'Create a game flow'}</h2>
			{#if !busy}
				<p class="text-muted-foreground text-sm">
					{readonly
						? 'This checkpoint has no game.ts.'
						: 'Design phases, turns and moves visually. Changes are saved in game.ts alongside the table setup.'}
				</p>
				{#if !readonly}
					<div class="flex flex-wrap justify-center gap-2">
						<Button onclick={() => create(newGame(gameName))}>New game</Button>
						<Button variant="outline" onclick={() => create(western)}>Western draft</Button>
						<Button variant="outline" onclick={() => fileInput.click()}>Import game.ts</Button>
					</div>
				{/if}
			{/if}
		</section>
	{:else}
		<div class="relative flex min-h-0 flex-1">
			<section class="flex min-w-0 flex-1 flex-col" aria-label="Flow editor">
				<div class="flex h-11 shrink-0 items-center gap-1 overflow-x-auto border-b px-3">
					<Button size="sm" variant="ghost" onclick={() => navigate()}><Layers />Phases</Button>
					{#if phase}
						<ChevronRight class="text-muted-foreground size-4 shrink-0" />
						<select
							aria-label="Phase"
							class="bg-background max-w-48 truncate rounded-md border px-2 py-1 text-sm"
							value={phaseId}
							onchange={(e) => navigate(phases.find((n) => n.id === e.currentTarget.value))}
						>
							{#each phases as item (item.id)}<option value={item.id}>{item.label}</option>{/each}
						</select>
					{/if}
					{#if !readonly && root}
						<Button
							variant="ghost"
							size="sm"
							aria-label={phase ? 'New stage' : 'New phase'}
							onclick={() => add(phase ? 'stage' : 'phase', phase)}
							><Plus />{phase ? 'Stage' : 'Phase'}</Button
						>
						{#if phase}<Button
								variant="ghost"
								size="sm"
								aria-label="New move"
								onclick={() => add('move', phase)}><Plus />Move</Button
							>{/if}
					{/if}
					<Button
						class="ml-auto"
						variant="ghost"
						size="sm"
						aria-pressed={panel === 'setup'}
						onclick={() => (panel = panel === 'setup' ? 'inspect' : 'setup')}
						>Setup references</Button
					>
					<Button
						variant="ghost"
						size="icon-sm"
						aria-label="Toggle inspector"
						aria-pressed={!!panel}
						onclick={() => (panel = panel ? null : 'inspect')}><PanelRight /></Button
					>
				</div>
				{#if flow && root}
					{#key phase?.id}
						<Canvas
							analysis={flow}
							{phase}
							{phases}
							{collapsed}
							{selected}
							{navigate}
							{add}
							{select}
							{editHook}
							{change}
							toggle={(n) =>
								(collapsed = collapsed.includes(n.id)
									? collapsed.filter((k) => k !== n.id)
									: [...collapsed, n.id])}
						/>
					{/key}
				{:else}
					<p class="text-destructive m-auto max-w-md p-6 text-sm" role="alert">
						{analysis.error ?? flow?.issues[0] ?? 'No game found.'} Open Source to edit game.ts.
					</p>
				{/if}
			</section>
			{#if panel}
				<aside
					class="bg-background absolute inset-y-0 right-0 z-10 flex w-80 max-w-full shrink-0 flex-col border-l shadow-lg lg:static lg:shadow-none"
					aria-label="Inspector"
				>
					<div class="flex h-11 shrink-0 items-center justify-between border-b px-3">
						<Button variant="ghost" size="sm" class="min-w-0" onclick={() => select('game')}
							><span class="truncate">{flow?.project.name || 'Game'}</span></Button
						>
						<Button
							variant="ghost"
							size="icon-sm"
							aria-label="Close inspector"
							onclick={() => (panel = null)}><X /></Button
						>
					</div>
					<div class="min-h-0 flex-1 space-y-4 overflow-y-auto p-4 text-sm">
						{#if panel === 'setup'}
							<h2 class="font-semibold">Setup references</h2>
							<p class="text-muted-foreground">
								Assign variable names in Setup to use table objects in game.ts.
							</p>
							{#if setup.error}<p role="alert" class="text-destructive">{setup.error}</p>{/if}
							{#each Object.entries(setup.data?.references ?? {}) as [name, item] (name)}
								<div class="flex items-center justify-between gap-2">
									<code class="truncate text-xs" title={'setup.' + name}>setup.{name}</code><Badge
										variant="secondary">{item.kind}</Badge
									>
								</div>
							{/each}
							{#if setup.data}<Button
									variant="outline"
									size="sm"
									onclick={() =>
										setup.data && download('setup.generated.ts', generateSetup(setup.data.table))}
									><Download />setup.generated.ts</Button
								>{/if}
						{:else if panel === 'check'}
							<h2 class="font-semibold">Rule status</h2>
							{#if missing}
								<p class="text-muted-foreground">
									Implement the missing rules in game.ts to enable Preview.
								</p>
							{/if}
							{#each pending as task (`${task.id}:${task.key}`)}
								<Button
									variant="outline"
									class="h-auto w-full flex-col items-start py-2 text-left whitespace-normal"
									onclick={() => editHook(task.id, task.key)}
								>
									{task.name} · {task.title}<span class="text-muted-foreground text-xs"
										>{statusLabels[task.status]}</span
									>
								</Button>
							{:else}<p>No pending rules.</p>{/each}
							<h2 class="font-semibold">Game file</h2>
							{#if checking}<p role="status">Checking game.ts…</p>
							{:else if !diagnostics}<Button variant="outline" size="sm" onclick={check}
									>Check changes</Button
								>
							{:else if !diagnostics.length && !flow?.issues.length && !analysis.error}<p
									role="status"
								>
									Game file checks passed.
								</p>{/if}
							{#each [...(flow?.issues ?? []), ...(diagnostics ?? [])] as error, i (i)}
								<p class="text-destructive text-xs break-words" role="alert">{error}</p>
							{/each}
							<p class="text-muted-foreground text-xs">
								Preview and Play game use your local rules. Multiplayer playtests use the selected
								server rules.
							</p>
						{:else if flow && selected}
							{#key selected}
								<fieldset disabled={readonly} class="min-w-0">
									<Inspector
										analysis={flow}
										{selected}
										siblings={siblings.filter((id) => flow.elements[id])}
										{select}
										{change}
										{add}
									/>
								</fieldset>
							{/key}
						{/if}
					</div>
				</aside>
			{/if}
		</div>
	{/if}
</div>

<Dialog.Root
	open={!!modal}
	onOpenChange={(open) => {
		if (!open) {
			modal = undefined;
			issue = '';
		}
	}}
>
	{#if modal}
		{@const title =
			modal.type === 'add'
				? `New ${modal.kind}`
				: modal.type === 'source'
					? 'game.ts'
					: ruleTitle(modal.field, flow ? findNode(flow.project, modal.id)?.kind : undefined)}
		{@const locked = readonly || (modal.type === 'rule' && !flow?.elements[modal.id]?.editable)}
		<Dialog.Content class={modal.type === 'source' ? 'sm:max-w-4xl' : ''}>
			<Dialog.Header>
				<Dialog.Title>{title}</Dialog.Title>
				<Dialog.Description
					>{modal.type === 'source'
						? 'Project TypeScript. Apply changes to update the diagram.'
						: modal.type === 'rule'
							? 'Describe the rule. Editing this text preserves its implementation.'
							: 'Choose a unique name for this part of the game.'}</Dialog.Description
				>
			</Dialog.Header>
			<form
				class="grid min-w-0 gap-4"
				onsubmit={(e) => {
					e.preventDefault();
					confirm();
				}}
			>
				{#if modal.type === 'add'}
					<label class="grid gap-2 text-sm font-medium"
						>Name<Input required bind:value={text} /></label
					>
				{:else}
					<Textarea
						aria-label={title}
						class={modal.type === 'source'
							? 'h-[60vh] resize-none font-mono text-xs whitespace-pre md:text-xs'
							: 'min-h-32'}
						bind:value={text}
						readonly={locked}
						spellcheck={modal.type !== 'source'}
					/>
				{/if}
				{#if issue}<p role="alert" class="text-destructive text-sm">{issue}</p>{/if}
				<Dialog.Footer>
					<Button
						variant="outline"
						onclick={() => {
							modal = undefined;
							issue = '';
						}}>{locked ? 'Close' : 'Cancel'}</Button
					>
					{#if !locked}<Button type="submit" disabled={modal.type !== 'rule' && !text.trim()}
							>{modal.type === 'add'
								? `Add ${modal.kind}`
								: modal.type === 'source'
									? 'Apply source'
									: 'Save rule'}</Button
						>{/if}
				</Dialog.Footer>
			</form>
		</Dialog.Content>
	{/if}
</Dialog.Root>

{#if playing}
	{#await import('$lib/code-flow/Playtest.svelte') then preview}
		<preview.default
			{source}
			{session}
			{gameName}
			needsReview={pending.length > 0}
			close={() => (playing = false)}
		/>
	{/await}
{/if}
