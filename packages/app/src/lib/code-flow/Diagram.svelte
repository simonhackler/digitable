<script lang="ts">
	import { onMount, tick } from 'svelte';
	import {
		ArrowRight,
		ChevronDown,
		ChevronRight,
		CirclePlay,
		Flag,
		Layers2,
		ListTree,
		Pencil,
		Plus,
		SlidersHorizontal,
		UserRound,
		UsersRound,
		Zap
	} from '@lucide/svelte';
	import Elk, { type ELK, type ElkNode } from 'elkjs/lib/elk-api.js';
	import workerUrl from 'elkjs/lib/elk-worker.min.js?url';
	import { stageList } from '$lib/code-flow/flow';
	import {
		graphModel,
		headerHeight,
		rowHeight,
		routeTitle,
		turnExit,
		wire
	} from '$lib/code-flow/graph';
	import type { BuilderEdge, BuilderNode, BuilderProject } from '$lib/code-flow/types';
	import { Badge } from '$lib/components/ui/badge';
	import { Button } from '$lib/components/ui/button';
	import { Card } from '$lib/components/ui/card';
	import { cn } from '$lib/utils/utils';

	let {
		project,
		insideTurn = false,
		playerCount,
		phases,
		phase,
		collapsed,
		selected,
		inspect,
		inspectEdges,
		navigate,
		toggle,
		add
	}: {
		project: BuilderProject;
		insideTurn?: boolean;
		playerCount?: number;
		phases: BuilderNode[];
		phase?: BuilderNode;
		collapsed: string[];
		selected?: string;
		inspect: (node: BuilderNode, turn?: boolean) => void;
		inspectEdges: (edges: BuilderEdge[]) => void;
		navigate: (node: BuilderNode) => void;
		toggle: (stage: BuilderNode) => void;
		add: (kind: 'phase' | 'stage' | 'move', parent?: BuilderNode) => void;
	} = $props();

	const id = $props.id();
	const colors = {
		phase: 'var(--chart-2)',
		stage: 'var(--chart-3)',
		activation: 'var(--chart-1)',
		handoff: 'var(--chart-5)'
	};
	const selection =
		'data-[selected=true]:ring-2 data-[selected=true]:ring-primary data-[selected=true]:ring-offset-2 ring-offset-background';
	const model = $derived(graphModel(project, phases, phase, collapsed, playerCount));
	let engine = $state.raw<ELK>();
	let failure = $state('');
	let hover = $state('');

	// Only send geometry to ELK. Text edits in the inspector should retain
	// the current layout, focus and scroll position.
	const geometry = $derived(JSON.stringify(model.graph));
	const pending = $derived(engine?.layout(JSON.parse(geometry) as ElkNode));

	onMount(() => {
		const worker = new Worker(workerUrl);
		worker.onerror = () => {
			failure = 'The graph layout worker could not load.';
		};
		engine = new Elk({ workerFactory: () => worker, algorithms: ['layered'] });
		return () => worker.terminate();
	});

	function emphasized(index: number) {
		const route = model.routes[index];
		const key = hover || selected;
		return (
			key &&
			(route.source.node.id === key ||
				route.target?.node.id === key ||
				route.edges.some((edge) => edge.id === key || edge.source === key))
		);
	}

	function highlight(key: string) {
		return {
			onpointerenter: () => (hover = key),
			onpointerleave: () => (hover = ''),
			onfocus: () => (hover = key),
			onblur: () => (hover = '')
		};
	}

	function box(shape: ElkNode) {
		return `left:${shape.x}px;top:${shape.y}px;width:${shape.width}px;height:${shape.height}px`;
	}

	let hook = $state<{ width: number; y: number }>();
	function connectTurnEnd(graph: HTMLElement) {
		const turn = graph.parentElement;
		const target = turn?.querySelector('[data-turn-end]');
		if (!turn || !target || !model.routes.some((route) => !route.target)) return;
		const observer = new ResizeObserver(() => {
			// Undo the canvas zoom to get the hook's position in SVG coordinates.
			const bounds = graph.getBoundingClientRect();
			const box = target.getBoundingClientRect();
			const scale = bounds.width / graph.offsetWidth;
			if (scale)
				hook = { width: box.width / scale, y: (box.top + box.height / 2 - bounds.top) / scale };
		});
		observer.observe(turn);
		observer.observe(target);
		return () => observer.disconnect();
	}

	function revealSelection(graph: HTMLElement) {
		void tick().then(() =>
			graph
				.querySelector('[data-selected=true]')
				?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
		);
	}
</script>

{#if failure}
	<p class="text-destructive text-sm" role="alert">{failure}</p>
{:else if !phases.length}
	<Button variant="outline" onclick={() => add('phase')}><Plus />Add first phase</Button>
{:else if pending}
	{#key geometry}
		{#await pending}
			<p class="text-muted-foreground text-sm" role="status">Arranging graph…</p>
		{:then layout}
			<section
				class="relative shrink-0"
				{@attach revealSelection}
				{@attach connectTurnEnd}
				aria-label={phase ? `${phase.label} graph` : 'Phase graph'}
				style:width={`${layout.width}px`}
				style:height={`${layout.height}px`}
			>
				<svg
					class="pointer-events-none absolute inset-0 overflow-visible fill-none"
					width={layout.width}
					height={layout.height}
					aria-hidden="true"
				>
					<defs>
						{#each Object.entries(colors) as [kind, color] (kind)}
							<marker
								id="{id}-arrow-{kind}"
								markerUnits="userSpaceOnUse"
								markerWidth="10"
								markerHeight="12"
								refX="9"
								refY="6"
								orient="auto"
							>
								<path d="M0 1 L10 6 L0 11 L2 6 Z" fill={color} />
							</marker>
						{/each}
					</defs>
					{#if hook}
						{#each layout.children ?? [] as vertex (vertex.id)}
							{@const i = Number(vertex.id.slice(1))}
							{#if vertex.id.startsWith('r') && !model.routes[i].target}
								<path
									d={turnExit(layout, vertex, hook)}
									stroke={colors.handoff}
									stroke-width={emphasized(i) ? 3.25 : 1.75}
									marker-end={`url(#${id}-arrow-handoff)`}
								/>
							{/if}
						{/each}
					{/if}
					{#each layout.edges ?? [] as edge (edge.id)}
						{@const i = Number(edge.id.slice(1).split(':')[0])}
						{@const route = model.routes[i]}
						{@const end = edge.id.endsWith(':end')}
						{#each edge.sections ?? [] as line (line.id)}
							{@const path = wire([line.startPoint, ...(line.bendPoints ?? []), line.endPoint])}
							<g stroke={colors[route.kind]}>
								<path d={path} stroke="var(--background)" stroke-width="6" />
								<path
									d={path}
									stroke-width={emphasized(i) ? 3.25 : 1.75}
									stroke-dasharray={route.kind === 'activation' ? '6 4' : undefined}
									marker-end={end ? `url(#${id}-arrow-${route.kind})` : undefined}
								/>
								{#if !end}
									<circle
										cx={line.startPoint.x}
										cy={line.startPoint.y}
										r="3.5"
										fill="var(--card)"
										stroke-width="2"
									/>
								{/if}
							</g>
						{/each}
					{/each}
				</svg>

				{#each layout.children ?? [] as vertex (vertex.id)}
					{@const i = Number(vertex.id.slice(1))}
					{#if vertex.id.startsWith('r')}
						{@const route = model.routes[i]}
						<Button
							variant="outline"
							class={cn(
								'bg-card dark:bg-card absolute grid content-center justify-stretch gap-0.5 border-(--route) px-2 text-xs whitespace-normal shadow-sm dark:border-(--route)',
								emphasized(i) && 'bg-muted dark:bg-muted border-2',
								selection
							)}
							data-selected={route.edges.some((edge) => edge.id === selected)}
							style="{box(vertex)};--route:{colors[route.kind]}"
							title={routeTitle(route, project)}
							onclick={() => inspectEdges(route.edges)}
							{...highlight(route.edges[0].id)}
						>
							<span class="line-clamp-2 font-semibold wrap-anywhere">{route.label}</span>
							{#if route.detail}
								<span class="text-muted-foreground truncate" title={route.detail}
									>{route.detail}</span
								>
							{/if}
						</Button>
					{:else}
						{@const card = model.cards[i]}
						{@const node = card.node}
						{@const stage = card.kind === 'stage'}
						{@const overview = card.kind === 'phase'}
						{@const exit = card.kind === 'exit'}
						{@const actions = insideTurn && card.kind === 'current'}
						<Card
							class={cn(
								'absolute gap-0 py-0',
								stage ? 'border-chart-3/60' : actions ? 'border-chart-1/60' : 'border-chart-2/60',
								selection
							)}
							style={box(vertex)}
							data-selected={!actions && selected === node.id}
							data-stage={stage ? node.id : undefined}
							role="region"
							aria-label={actions
								? 'Available actions'
								: `${stage ? 'Stage' : 'Phase'} · ${node.label}`}
						>
							{#if overview || exit}
								<Button
									variant="ghost"
									class="h-20 w-full justify-between px-4 text-left"
									aria-label={`Open ${node.label}`}
									title={node.label}
									onclick={() => {
										hover = '';
										navigate(node);
									}}
									{...highlight(node.id)}
								>
									<span class="grid min-w-0 gap-1">
										<span class="text-muted-foreground flex items-center gap-1.5 text-xs">
											<Layers2 class="text-chart-2" />{exit ? 'Go to phase' : 'Phase'}
											{#if node.start}<Badge variant="secondary"><CirclePlay />Start</Badge>{/if}
											{#if node.lifecycle?.terminal}<Badge variant="secondary"
													><Flag />End game</Badge
												>{/if}
										</span>
										<strong class="truncate text-base font-semibold">{node.label}</strong>
									</span>
									<ArrowRight />
								</Button>
								{#if overview}
									{@const stages = stageList(project, node).length}
									<footer class="flex flex-1 items-center gap-1 border-t pr-2 pl-4">
										<span class="text-muted-foreground mr-auto text-xs">
											{stages}
											{stages === 1 ? 'stage' : 'stages'} · {card.moves.length}
											{card.moves.length === 1 ? 'move' : 'moves'}
										</span>
										{#if !node.lifecycle?.terminal}
											<Button
												variant="ghost"
												size="icon-sm"
												aria-label={`Turn settings · ${node.label}`}
												title="Turn settings"
												onclick={() => inspect(node, true)}><SlidersHorizontal /></Button
											>
										{/if}
										<Button
											variant="ghost"
											size="icon-sm"
											aria-label={`Edit phase · ${node.label}`}
											title="Edit phase"
											onclick={() => inspect(node)}><Pencil /></Button
										>
									</footer>
								{/if}
							{:else}
								<header class="relative shrink-0 px-3 py-2" style:height={`${headerHeight}px`}>
									{#if actions}
										<div class="grid gap-1 pt-1 pr-8">
											<span class="text-muted-foreground flex items-center gap-1 text-xs"
												><Zap class="text-chart-1 size-4" />Moves</span
											>
											<strong class="font-semibold">Available actions</strong>
										</div>
									{:else}
										<Button
											variant="ghost"
											class="grid h-12 w-[calc(100%-3.5rem)] justify-stretch gap-0 px-1 text-left"
											title={node.label}
											onclick={() => inspect(node)}
											{...highlight(node.id)}
										>
											<span class="text-muted-foreground flex items-center gap-1.5 text-xs">
												{#if stage}<ListTree class="text-chart-3" />Stage{:else}<Layers2
														class="text-chart-2"
													/>Phase{/if}
												{#if node.lifecycle?.terminal}<Badge variant="secondary"
														><Flag />End game</Badge
													>
												{:else if card.entry}<Badge variant="secondary"
														><CirclePlay />Turn start</Badge
													>{/if}
											</span>
											<strong class="truncate text-base font-semibold">{node.label}</strong>
										</Button>
									{/if}
									{#if card.actor}
										<Button
											size="xs"
											variant="ghost"
											class="text-muted-foreground max-w-full px-1"
											title={card.actor.label}
											onclick={() =>
												card.entries?.length ? inspectEdges(card.entries) : inspect(node, actions)}
										>
											{#if card.actor.group}<UsersRound />{:else}<UserRound />{/if}
											<span class="truncate">{card.actor.label}</span>
										</Button>
									{:else}
										<span
											class="text-muted-foreground block truncate px-1 text-xs"
											title={actions ? undefined : node.lifecycle?.terminal || node.description}
										>
											{actions
												? 'Add a move to get started'
												: node.lifecycle?.terminal || node.description || 'Phase transitions'}
										</span>
									{/if}
									<div class="absolute top-2 right-2 flex">
										{#if !node.lifecycle?.terminal && (stage || actions || card.entry)}
											<Button
												variant="ghost"
												size="icon-sm"
												title="Add move"
												aria-label={`Add move to ${node.label}`}
												onclick={() => add('move', node)}><Plus /></Button
											>
										{/if}
										{#if stage}
											<Button
												variant="ghost"
												size="icon-sm"
												aria-expanded={!card.folded}
												aria-label={`${card.folded ? 'Expand' : 'Collapse'} ${node.label}`}
												onclick={() => toggle(node)}
											>
												{#if card.folded}<ChevronRight />{:else}<ChevronDown />{/if}
											</Button>
										{/if}
									</div>
								</header>
								{#if !card.folded}
									{#each card.moves as move (move.id)}
										<div class="shrink-0 px-2.5 py-1" style:height={`${rowHeight}px`}>
											<Button
												variant="outline"
												class={cn(
													'h-full w-full justify-start gap-2 text-left whitespace-normal shadow-xs',
													selection
												)}
												data-selected={move.id === selected}
												title={move.actor ? `${move.label} · ${move.actor}` : move.label}
												onclick={() => inspect(move)}
												{...highlight(move.id)}
											>
												<Zap class="text-chart-1" />
												<span class="min-w-0">
													<strong
														class={cn(
															'block font-semibold wrap-anywhere',
															move.actor ? 'truncate' : 'line-clamp-2'
														)}>{move.label}</strong
													>
													{#if move.actor}<span class="text-muted-foreground block truncate text-xs"
															>{move.actor}</span
														>{/if}
												</span>
											</Button>
										</div>
									{/each}
								{/if}
							{/if}
						</Card>
					{/if}
				{/each}
			</section>
		{:catch error}
			<p class="text-destructive text-sm" role="alert">Could not arrange graph: {error.message}</p>
		{/await}
	{/key}
{:else}
	<p class="text-muted-foreground text-sm" role="status">Arranging graph…</p>
{/if}
