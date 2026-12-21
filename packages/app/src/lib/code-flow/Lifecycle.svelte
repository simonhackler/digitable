<script lang="ts">
	import {
		ArrowDown,
		ArrowRight,
		Diamond,
		Pencil,
		Plus,
		Repeat2,
		SlidersHorizontal
	} from '@lucide/svelte';
	import type { Snippet } from 'svelte';
	import { participants } from '$lib/code-flow/flow';
	import { findNode, phaseTurn } from '$lib/code-flow/model';
	import { ruleCaption, ruleTitle, statusLabels } from '$lib/code-flow/rules';
	import { defaultPhaseName, type Analysis, type Change } from '$lib/code-flow/source';
	import { limitSummary, orderSummary, type HookField } from '$lib/code-flow/turns';
	import type { BuilderNode } from '$lib/code-flow/types';
	import { Badge } from '$lib/components/ui/badge';
	import { Button } from '$lib/components/ui/button';
	import { Card } from '$lib/components/ui/card';
	import { cn } from '$lib/utils/utils';

	let {
		analysis,
		phase,
		selected,
		select,
		editHook,
		change,
		navigate,
		children
	}: {
		analysis: Analysis;
		phase?: BuilderNode;
		selected: string;
		select: (id: string) => void;
		editHook: (id: string, field: HookField) => void;
		change: (id: string, action: Change) => void;
		navigate: (phase: BuilderNode) => void;
		children: Snippet;
	} = $props();

	const { project, elements } = $derived(analysis);
	const game = $derived(findNode(project, 'game'));
	const turn = $derived(phase && phaseTurn(project, phase.id));
	const destination = $derived(
		phase &&
			findNode(project, project.edges.find((edge) => edge.id === `${phase.id}/next`)?.target ?? '')
	);
	const selection = 'ring-primary ring-offset-background ring-2 ring-offset-2';
</script>

{#snippet hook(node: BuilderNode, field: HookField)}
	{@const info = elements[node.id]}
	{@const rule = info.rules[field]}
	{@const condition = field === 'endIf'}
	{@const label =
		field === 'next'
			? ruleCaption(rule, info.customDestination ? 'Choose by rule' : '')
			: node.lifecycle?.[field]}
	<Button
		variant="outline"
		data-turn-end={node.kind === 'turn' && condition ? '' : undefined}
		class={cn(
			'bg-card dark:bg-card relative h-auto min-h-9 w-104 justify-start gap-2 px-3 py-2 text-left whitespace-normal',
			!label && 'border-dashed',
			condition && 'border-chart-2/70 dark:border-chart-2/70'
		)}
		title={rule && statusLabels[rule.status]}
		onclick={() => editHook(node.id, field)}
	>
		{#if condition}<Diamond class="text-chart-2" />{/if}
		<span class="mr-auto text-xs font-semibold whitespace-nowrap"
			>{ruleTitle(field, node.kind)}</span
		>
		{#if label}
			<span class="flex-1 text-sm font-normal wrap-anywhere">{label}</span>
			<Pencil class="text-muted-foreground size-3.5" />
		{:else}
			<span class="text-muted-foreground flex items-center gap-1 text-xs">
				<Plus class="size-3.5" />{condition ? 'Add condition' : 'Add rule'}
			</span>
		{/if}
		{#if rule && (rule.status === 'missing' || rule.status === 'review')}
			<span class="bg-destructive absolute -top-1 -right-1 size-2.5 rounded-full">
				<span class="sr-only">{statusLabels[rule.status]}</span>
			</span>
		{/if}
	</Button>
{/snippet}

<div class="text-foreground flex w-max flex-col items-center gap-2">
	{#if phase && turn}
		{@const fields = elements[turn.id]}
		{@const info = elements[phase.id]}
		{@const order = orderSummary(turn, fields)}
		{@const rail = phase.lifecycle?.endIf ? 'border-chart-2' : 'border-ring border-dashed'}
		<Button
			variant="outline"
			class={cn(
				'bg-card dark:bg-card h-auto max-w-md gap-3 px-4 py-2 whitespace-normal shadow-sm',
				selected === phase.id && selection
			)}
			aria-label={`Phase settings · ${phase.label}`}
			onclick={() => select(phase.id)}
		>
			<Badge variant="secondary">Phase</Badge>
			<span class="text-base font-semibold wrap-anywhere">{phase.label}</span>
			<SlidersHorizontal class="text-muted-foreground" />
		</Button>
		{@render hook(phase, 'onBegin')}
		<ArrowDown class="text-muted-foreground size-5" />

		<div class="relative mx-12 flex flex-col items-center gap-2">
			<div class="relative">
				<!-- The return path grows with the graph and meets the decision at its midpoint. -->
				<div
					class={cn(
						'absolute top-6 -bottom-9 -left-12 w-11 rounded-tl-xl border-t-2 border-l-2',
						rail
					)}
				>
					<ArrowRight class="text-muted-foreground absolute -top-2.5 -right-1 size-5" />
					<span
						class="bg-background text-muted-foreground absolute top-1/2 -left-px -translate-1/2 -rotate-90 px-2 py-1 text-xs font-medium whitespace-nowrap"
					>
						{turn.maxMoves === 1 && order === 'Clockwise'
							? 'Next player clockwise'
							: 'Continue play'}
					</span>
				</div>
				<Card
					class={cn('min-w-md items-center gap-2 p-3', selected === turn.id && selection)}
					role="region"
					aria-label={`Turn · ${turn.label}`}
				>
					<Button
						variant="ghost"
						class="h-auto justify-start gap-2 self-stretch py-2 text-left whitespace-normal"
						aria-label={`Turn settings · ${phase.label}`}
						onclick={() => select(turn.id)}
					>
						<Repeat2 class="size-5" />
						<Badge variant="secondary">Turn</Badge>
						<span class="mr-auto max-w-xs text-base font-semibold wrap-anywhere">{turn.label}</span>
						<SlidersHorizontal class="text-muted-foreground" /> Settings
					</Button>
					<div class="flex max-w-xl flex-wrap justify-center gap-1.5 pb-1">
						<Badge variant="secondary">
							{fields.dynamicTurn || (fields.activePlayers && !turn.turnParticipation)
								? 'Custom activation'
								: participants(turn.turnParticipation).label}
						</Badge>
						<Badge variant="secondary">{order}</Badge>
						<Badge variant="secondary">{limitSummary(turn, fields)}</Badge>
					</div>
					{@render hook(turn, 'onBegin')}
					{@render children()}
					{@render hook(turn, 'onMove')}
					{@render hook(turn, 'endIf')}
					{@render hook(turn, 'onEnd')}
				</Card>
			</div>
			<ArrowDown class="text-muted-foreground size-5" />
			<div class="relative flex justify-center self-stretch">
				<div
					class={cn(
						'absolute top-0 right-1/2 bottom-1/2 -left-12 rounded-bl-xl border-b-2 border-l-2',
						rail
					)}
				></div>
				<span
					class="bg-background absolute top-1/2 right-[calc(50%+13.25rem)] -translate-y-1/2 px-1.5 text-xs font-semibold"
					>No</span
				>
				{@render hook(phase, 'endIf')}
			</div>
		</div>
		<div class="relative">
			<ArrowDown class="text-muted-foreground size-5" />
			<span class="absolute top-1/2 left-6 -translate-y-1/2 text-xs font-semibold">Yes</span>
		</div>
		{@render hook(phase, 'onEnd')}
		<ArrowDown class="text-muted-foreground size-5" />
		{#if !info.customDestination}
			<Card class="flex-row items-center gap-2 p-2 pl-3">
				<label class="flex items-center gap-3 text-xs font-semibold">
					Next phase
					<select
						class="border-input bg-background focus-visible:ring-ring/50 max-w-56 rounded-md border px-2 py-1.5 text-sm font-normal shadow-xs outline-none focus-visible:ring-3 disabled:opacity-50 dark:scheme-dark"
						value={destination ? elements[destination.id].key : ''}
						disabled={!info.editable}
						onchange={(event) =>
							change(phase.id, { field: 'next', value: event.currentTarget.value })}
					>
						<option value=""
							>{info.rules.next?.text
								? 'Choose by rule'
								: info.next
									? 'Unknown phase'
									: 'None'}</option
						>
						{#each project.nodes.filter((node) => node.kind === 'phase') as option (option.id)}
							<option value={elements[option.id].key || defaultPhaseName}>{option.label}</option>
						{/each}
					</select>
				</label>
				{#if destination}
					<Button
						variant="ghost"
						size="sm"
						aria-label={`Open ${destination.label}`}
						onclick={() => navigate(destination)}
					>
						Open <ArrowRight />
					</Button>
				{:else if !info.rules.next?.text}
					<Button variant="ghost" size="sm" onclick={() => editHook(phase.id, 'next')}
						><Plus />By rule</Button
					>
				{/if}
			</Card>
		{/if}
		{#if info.customDestination || info.rules.next?.text}
			{@render hook(phase, 'next')}
		{/if}
	{:else}
		{#if game && elements[game.id]}
			{@render hook(game, 'setup')}
			<ArrowDown class="text-muted-foreground size-5" />
		{/if}
		{@render children()}
		{#if game && elements[game.id]}
			<ArrowDown class="text-muted-foreground size-5" />
			{@render hook(game, 'endIf')}
			<ArrowDown class="text-muted-foreground size-5" />
			{@render hook(game, 'onEnd')}
		{/if}
	{/if}
</div>
