<script lang="ts">
	import { ArrowDown, ArrowLeft, ArrowUp, ChevronRight, Plus, Trash2 } from '@lucide/svelte';
	import { stageList } from '$lib/code-flow/flow';
	import { findNode, owningNode, phaseTurn } from '$lib/code-flow/model';
	import { ruleTitle, statusLabels, type RuleKey } from '$lib/code-flow/rules';
	import type { Analysis, Change } from '$lib/code-flow/source';
	import { orders, orderSummary, limitSummary, type Preset } from '$lib/code-flow/turns';
	import type { BuilderNode } from '$lib/code-flow/types';
	import { Badge } from '$lib/components/ui/badge';
	import { Button } from '$lib/components/ui/button';
	import { Input } from '$lib/components/ui/input';
	import { Label } from '$lib/components/ui/label';
	import { Textarea } from '$lib/components/ui/textarea';
	import Inputs from './Inputs.svelte';

	let {
		analysis,
		selected,
		siblings,
		select,
		change,
		add
	}: {
		analysis: Analysis;
		selected: string;
		siblings: string[];
		select: (id: string) => void;
		change: (id: string, action: Change) => void;
		add: (kind: 'phase' | 'stage' | 'move', parent?: BuilderNode) => void;
	} = $props();

	const prefix = $props.id();
	const selectClass =
		'border-input bg-background focus-visible:border-ring focus-visible:ring-ring/50 h-8 w-full min-w-0 rounded-md border px-2 text-sm shadow-xs outline-none focus-visible:ring-3 dark:scheme-dark';
	const { project, elements } = $derived(analysis);
	const info = $derived(elements[selected]);
	const node = $derived(findNode(project, selected));
	const edge = $derived(project.edges.find((e) => e.id === selected));
	const parent = $derived(
		findNode(project, node?.parentId ?? info?.sourceId ?? edge?.source ?? '')
	);
	const phase = $derived(owningNode(project, node?.id ?? parent?.id ?? '', 'phase'));
	const turn = $derived(phase && phaseTurn(project, phase.id));
	const stages = $derived(phase ? stageList(project, phase) : []);
	const phases = $derived(project.nodes.filter((n) => n.kind === 'phase'));
	const children = $derived(
		node?.kind === 'game'
			? phases
			: project.nodes.filter(
					(n) =>
						n.kind !== 'turn' &&
						(n.parentId === selected || (node?.kind === 'phase' && n.parentId === turn?.id))
				)
	);
	const branches = $derived(elements[node?.id ?? parent?.id ?? '']?.transitionIds ?? []);
	const position = $derived(info?.priority ?? -1);
	const fallback = $derived(
		branches.findIndex((id) => elements[id]?.rules.when?.status === 'empty')
	);
	const implicit = $derived(node?.kind === 'phase' && !info?.key);
	const events: Record<string, string> = {
		setPhase: 'Go to phase',
		setStage: 'Go to stage',
		endStage: 'End stage',
		setActivePlayers: 'Change who can act',
		endTurn: 'End turn',
		endPhase: 'End phase',
		next: 'Next destination'
	};
	const hints = {
		playerView: 'What is public? What stays secret, and from whom?',
		order: 'Who starts? Who plays next? When does the rotation stop?',
		move: 'Who can do this, when is it allowed and what changes?',
		enumerate: 'Which choices should be offered to the player?',
		when: 'When should this happen after the move?'
	} satisfies Partial<Record<RuleKey, string>>;
	const scopes = {
		currentPlayer: 'Turn owner',
		all: 'All players',
		others: 'Other players',
		specificPlayers: 'Selected seats'
	};
	const playerLimits = ['minPlayers', 'maxPlayers'] as const;
	const moveLimits = ['minMoves', 'maxMoves'] as const;
	const notes = ['actor', 'requirements', 'effects'] as const;
	type Scope = keyof typeof scopes;
	const group = $derived(info?.participation);
	const scope = $derived(group?.scope ?? 'currentPlayer');
	const stage = $derived(group?.stage ?? null);

	function update(action: Change) {
		change(selected, action);
	}

	function participate(
		participation: Scope,
		stage: string | null,
		seats = group?.players ?? ['0']
	) {
		update({ participation, stage, seats });
	}
</script>

{#snippet rule(key: keyof typeof hints)}
	{@const spec = info.rules[key]}
	{#if spec}
		{@const problem = spec.status === 'missing' || spec.status === 'review'}
		<div class="grid min-w-0 grid-cols-1 gap-1.5">
			<Label class="text-xs" for="{prefix}-{key}">{ruleTitle(key, node?.kind)}</Label>
			<Textarea
				id="{prefix}-{key}"
				aria-describedby="{prefix}-{key}-status"
				class="bg-background max-h-56 resize-y px-2 text-sm"
				data-field={key}
				rows={spec.text.length > 95 ? 4 : 2}
				placeholder={hints[key]}
				value={spec.text}
				onchange={(e) => update({ rule: key, text: e.currentTarget.value })}
			/>
			<Badge
				id="{prefix}-{key}-status"
				aria-live="polite"
				variant={problem ? 'outline' : 'secondary'}
				class={['justify-self-end', problem && 'border-destructive/30 text-destructive']}
			>
				{statusLabels[spec.status]}
			</Badge>
		</div>
	{/if}
{/snippet}

{#snippet link(id: string, name: string, detail: string)}
	<Button
		variant="ghost"
		class="h-auto w-full min-w-0 justify-between px-2 py-2 text-left whitespace-normal"
		onclick={() => select(id)}
	>
		<span class="min-w-0 wrap-anywhere">
			{name}
			<span class="text-muted-foreground mt-0.5 block text-xs font-normal">{detail}</span>
		</span>
		<ChevronRight class="text-muted-foreground" aria-hidden="true" />
	</Button>
{/snippet}

{#snippet participation()}
	{#if info.customParticipation}
		<p class="text-muted-foreground text-xs leading-relaxed">
			Ask a coding agent to change this custom participation rule.
		</p>
	{:else}
		<div class="grid min-w-0 grid-cols-1 gap-1.5">
			<Label class="text-xs" for="{prefix}-scope">
				{node ? 'Who can act at turn start' : 'Who can act next'}
			</Label>
			<select
				id="{prefix}-scope"
				class={selectClass}
				value={scope}
				onchange={(e) => participate(e.currentTarget.value as Scope, stage)}
			>
				{#each Object.entries(scopes) as [value, label] (value)}
					<option {value}>{label}</option>
				{/each}
			</select>
		</div>
		{#if scope === 'specificPlayers'}
			<div class="grid gap-1.5">
				<Label class="text-xs" for="{prefix}-seats">Seat numbers · separated by commas</Label>
				<Input
					id="{prefix}-seats"
					class="h-8 px-2 text-sm"
					value={group?.players?.join(', ')}
					onchange={(e) =>
						participate(
							scope,
							stage,
							e.currentTarget.value.split(',').map((s) => s.trim())
						)}
				/>
			</div>
		{/if}
		{#if stages.length}
			<div class="grid min-w-0 grid-cols-1 gap-1.5">
				<Label class="text-xs" for="{prefix}-stage">Active stage</Label>
				<select
					id="{prefix}-stage"
					class={selectClass}
					value={stage ?? ''}
					onchange={(e) => participate(scope, e.currentTarget.value || null)}
				>
					<option value="">No stage</option>
					{#each stages as option (option.id)}
						<option value={elements[option.id].key}>{option.label}</option>
					{/each}
				</select>
			</div>
		{/if}
	{/if}
{/snippet}

{#if info}
	<div class="text-foreground grid w-full min-w-0 shrink-0 grid-cols-1 gap-3 text-sm">
		{#if siblings.length > 1}
			<div class="grid min-w-0 grid-cols-1 gap-1.5">
				<Label class="text-xs" for="{prefix}-siblings">Grouped transitions</Label>
				<select
					id="{prefix}-siblings"
					class={selectClass}
					value={selected}
					onchange={(e) => select(e.currentTarget.value)}
				>
					{#each siblings as id (id)}
						{@const route = project.edges.find((e) => e.id === id)}
						<option value={id}>
							{findNode(project, route?.source ?? '')?.label} · {elements[id]?.label ||
								route?.condition ||
								events[elements[id]?.event ?? '']}
						</option>
					{/each}
				</select>
			</div>
		{/if}
		<header class="grid min-w-0 grid-cols-1 gap-1">
			{#if parent}
				{@const owner = parent.kind === 'turn' && phase ? phase : parent}
				<Button
					variant="link"
					size="xs"
					class="text-muted-foreground max-w-full justify-self-start px-0"
					onclick={() => select(owner.id)}
				>
					<ArrowLeft aria-hidden="true" /><span class="truncate">{owner.label}</span>
				</Button>
			{/if}
			<div class="flex items-start justify-between gap-2">
				<h2 class="min-w-0 text-base leading-snug font-semibold wrap-anywhere">
					{node?.kind === 'turn'
						? 'Turn settings'
						: (node?.label ?? events[info.event ?? ''] ?? 'Transition')}
				</h2>
				{#if node?.kind !== 'turn'}
					<Badge variant="secondary" class="capitalize">{node?.kind ?? 'transition'}</Badge>
				{/if}
			</div>
		</header>
		{#if info.editable}
			{#if node?.kind === 'phase' && turn}
				<div class="bg-muted/30 rounded-lg border">
					{@render link(
						turn.id,
						'Turn settings',
						`${orderSummary(turn, elements[turn.id])} · ${limitSummary(turn, elements[turn.id])}`
					)}
				</div>
				{#if !node.start && !implicit}
					<Button variant="outline" size="sm" onclick={() => update({ start: true })}>
						Make starting phase
					</Button>
				{/if}
			{/if}
			{#if info.event !== 'next'}
				<div class="grid gap-1.5">
					<Label class="text-xs" for="{prefix}-label">Label</Label>
					<Input
						id="{prefix}-label"
						class="h-8 px-2 text-sm"
						value={info.label ?? node?.label ?? edge?.label ?? ''}
						onchange={(e) => update({ field: 'label', value: e.currentTarget.value })}
					/>
				</div>
			{/if}
			{#if node?.kind === 'stage'}
				<div class="grid min-w-0 grid-cols-1 gap-1.5">
					<Label class="text-xs" for="{prefix}-description">Description</Label>
					<Textarea
						id="{prefix}-description"
						class="bg-background max-h-48 min-h-14 resize-y px-2 text-sm"
						rows={2}
						value={info.description ?? ''}
						onchange={(e) => update({ field: 'description', value: e.currentTarget.value })}
					/>
				</div>
			{/if}
			{#if node?.kind === 'game'}
				<div class="grid grid-cols-2 gap-2">
					{#each playerLimits as field (field)}
						<div class="grid min-w-0 gap-1.5">
							<Label class="text-xs" for="{prefix}-{field}">
								{field === 'minPlayers' ? 'Min' : 'Max'} players
							</Label>
							<Input
								id="{prefix}-{field}"
								class="h-8 px-2 text-sm"
								type="number"
								min={1}
								value={info[field]}
								placeholder={field === 'maxPlayers' ? String(info.minPlayers ?? 2) : '2'}
								onchange={(e) => update({ field, value: e.currentTarget.value })}
							/>
						</div>
					{/each}
				</div>
				{@render rule('playerView')}
			{/if}
			{#if node?.kind === 'turn'}
				<p class="text-muted-foreground text-xs leading-relaxed">
					These rules repeat for each turn. The turn owner and the players who can act may be
					different.
				</p>
				{#if info.preset}
					<div class="grid min-w-0 grid-cols-1 gap-1.5">
						<Label class="text-xs" for="{prefix}-order-preset">Turn order</Label>
						<select
							id="{prefix}-order-preset"
							class={selectClass}
							value={info.preset}
							onchange={(e) => update({ preset: e.currentTarget.value as Preset })}
						>
							{#each Object.entries(orders) as [value, label] (value)}
								<option {value}>{label}</option>
							{/each}
						</select>
					</div>
				{:else}
					<p class="text-muted-foreground text-xs leading-relaxed">
						{orderSummary(node, info)} · Describe changes to this order below.
					</p>
				{/if}
				{@render rule('order')}
				<div class="grid grid-cols-2 gap-2">
					{#each moveLimits as field (field)}
						<div class="grid min-w-0 gap-1.5">
							<Label class="text-xs" for="{prefix}-{field}">
								{field === 'minMoves' ? 'Min' : 'Max'} moves per turn
							</Label>
							<Input
								id="{prefix}-{field}"
								class="h-8 px-2 text-sm"
								type="number"
								min={field === 'minMoves' ? 0 : 1}
								disabled={!!info[field] && node[field] === undefined}
								placeholder={field === 'minMoves' ? '0' : 'Unlimited'}
								value={node[field]}
								onchange={(e) => update({ field, value: e.currentTarget.value })}
							/>
						</div>
					{/each}
				</div>
				{@render participation()}
			{/if}
			{#if node?.kind === 'stage' && !info.customDestination}
				{@const target = elements[`${node.id}/next`]?.target}
				<div class="grid min-w-0 grid-cols-1 gap-1.5">
					<Label class="text-xs" for="{prefix}-next">Next stage</Label>
					<select
						id="{prefix}-next"
						class={selectClass}
						value={target ?? ''}
						onchange={(e) => update({ field: 'next', value: e.currentTarget.value })}
					>
						<option value="">None</option>
						{#each stages as option (option.id)}
							<option value={elements[option.id].key}>{option.label}</option>
						{/each}
					</select>
				</div>
			{/if}
			{#if node?.kind === 'move'}
				{@render rule('move')}
				{@render rule('enumerate')}
				<Inputs
					choices={info.choices}
					save={(input, removeInput) => update({ input, removeInput })}
				/>
				<section class="grid min-w-0 grid-cols-1 gap-2 border-t pt-3">
					<h3 class="font-semibold">
						Transitions <span class="text-muted-foreground text-xs font-normal"
							>· first match wins</span
						>
					</h3>
					{#if branches.length}
						<div class="grid min-w-0 grid-cols-1 divide-y rounded-lg border">
							{#each branches as id, i (id)}
								{@const route = elements[id]}
								{#if route}
									{@const event = events[route.event ?? ''] ?? 'Custom transition'}
									{@const destination = findNode(
										project,
										project.edges.find((e) => e.id === id)?.target ?? ''
									)}
									{@render link(
										id,
										`${i + 1}. ${route.label || event}`,
										`${route.rules.when?.status === 'empty' ? 'Fallback' : 'Conditional'} · ${event}${route.target ? ' → ' + (destination?.label ?? route.target) : ''}`
									)}
								{:else}
									<p class="text-muted-foreground p-2 text-xs">
										{i + 1}. Custom transition · Read-only
									</p>
								{/if}
							{/each}
						</div>
					{/if}
					{#if fallback >= 0 && fallback < branches.length - 1}
						<p role="alert" class="text-destructive text-xs leading-relaxed">
							Transition {fallback + 1} always runs if reached. Later branches are unreachable.
						</p>
					{/if}
					<Button
						variant="outline"
						size="sm"
						onclick={() => update({ add: 'transition', key: '' })}
					>
						<Plus aria-hidden="true" />Add transition
					</Button>
				</section>
			{:else if !node && info.event}
				{#if info.event !== 'next'}
					{#if fallback >= 0 && position > fallback}
						<p role="alert" class="text-destructive text-xs leading-relaxed">
							An earlier fallback prevents this transition from running. Move it before the fallback
							or edit the earlier condition.
						</p>
					{/if}
					<div class="flex items-center gap-1.5 border-t pt-3">
						<strong class="mr-auto text-xs font-semibold" aria-live="polite">
							Priority {position + 1} of {branches.length}
						</strong>
						<Button
							variant="outline"
							size="icon-sm"
							aria-label="Move earlier"
							disabled={position <= 0}
							onclick={() => update({ shift: -1 })}
						>
							<ArrowUp aria-hidden="true" />
						</Button>
						<Button
							variant="outline"
							size="icon-sm"
							aria-label="Move later"
							disabled={position < 0 || position >= branches.length - 1}
							onclick={() => update({ shift: 1 })}
						>
							<ArrowDown aria-hidden="true" />
						</Button>
					</div>
					{@render rule('when')}
					<p class="text-muted-foreground text-xs leading-relaxed">
						{info.rules.when?.status !== 'empty'
							? 'Checked after a successful move. The first matching transition runs.'
							: 'Without a condition this is the fallback. Place it last.'}
					</p>
					<div class="grid min-w-0 grid-cols-1 gap-1.5">
						<Label class="text-xs" for="{prefix}-event">Event</Label>
						<select
							id="{prefix}-event"
							class={selectClass}
							value={info.event}
							onchange={(e) => update({ field: 'event', value: e.currentTarget.value })}
						>
							{#each Object.entries(events) as [value, label] (value)}
								{#if value !== 'next'}
									<option
										{value}
										disabled={(value === 'setStage' && !stages.length) ||
											(value === 'setPhase' && !phases.some((p) => elements[p.id].key))}
										>{label}</option
									>
								{/if}
							{/each}
						</select>
					</div>
				{/if}
				{#if info.event === 'setPhase' || info.event === 'setStage' || info.event === 'next'}
					{@const destinations =
						info.event === 'setPhase' || (info.event === 'next' && parent?.kind === 'phase')
							? phases
							: stages}
					<div class="grid min-w-0 grid-cols-1 gap-1.5">
						<Label class="text-xs" for="{prefix}-target">Destination</Label>
						<select
							id="{prefix}-target"
							class={selectClass}
							value={info.target ?? ''}
							onchange={(e) => update({ field: 'target', value: e.currentTarget.value })}
						>
							<option disabled value="">Choose a destination</option>
							{#each destinations as option (option.id)}
								<option value={elements[option.id].key}>{option.label}</option>
							{/each}
						</select>
					</div>
				{:else if info.event === 'setActivePlayers'}
					{@render participation()}
				{/if}
			{/if}
			{#if node}
				<details class="border-t pt-2">
					<summary
						class="focus-visible:ring-ring/50 cursor-pointer rounded-md py-1 text-xs font-semibold focus-visible:ring-3"
					>
						Rule notes
					</summary>
					{#each notes as field (field)}
						<div class="mt-2 grid gap-1.5">
							<Label class="text-xs" for="{prefix}-{field}">
								{field[0].toUpperCase() + field.slice(1)}
							</Label>
							<Input
								id="{prefix}-{field}"
								class="h-8 px-2 text-sm"
								value={node[field] ?? ''}
								onchange={(e) => update({ field, value: e.currentTarget.value })}
							/>
						</div>
					{/each}
				</details>
			{/if}
		{:else}
			<p class="text-muted-foreground text-xs leading-relaxed">
				This shared or custom rule is read-only. Ask a coding agent to change it.
			</p>
		{/if}
		{#if node && node.kind !== 'move'}
			{#if children.length}
				<div class="grid min-w-0 grid-cols-1 divide-y rounded-lg border">
					{#each children as child (child.id)}
						{@render link(child.id, child.label, child.kind)}
					{/each}
				</div>
			{/if}
			{#if info.editable && node.kind !== 'turn'}
				<div class="flex flex-wrap gap-2">
					{#if node.kind === 'game'}
						<Button variant="outline" size="sm" class="grow" onclick={() => add('phase', node)}>
							<Plus aria-hidden="true" />Add phase
						</Button>
					{:else}
						{#if node.kind === 'phase'}
							<Button variant="outline" size="sm" class="grow" onclick={() => add('stage', node)}>
								<Plus aria-hidden="true" />Add stage
							</Button>
						{/if}
						<Button variant="outline" size="sm" class="grow" onclick={() => add('move', node)}>
							<Plus aria-hidden="true" />Add move
						</Button>
					{/if}
				</div>
			{/if}
		{/if}
		{#if info.editable && !implicit && node?.kind !== 'game' && node?.kind !== 'turn'}
			<div class="border-t pt-3">
				<Button variant="destructive" size="sm" onclick={() => update({ remove: true })}>
					<Trash2 aria-hidden="true" />Remove {node?.kind ?? 'transition'}
				</Button>
			</div>
		{/if}
	</div>
{:else}
	<p class="text-muted-foreground text-sm">Choose a phase or move to inspect its rules.</p>
{/if}
