<script lang="ts">
	import { Fullscreen, Minus, Plus } from '@lucide/svelte';
	import { Button } from '$lib/components/ui/button';
	import type { Analysis, Change } from './source';
	import type { BuilderNode } from './types';
	import type { RuleKey } from './rules';
	import { findNode, phaseTurn } from './model';
	import Diagram from './Diagram.svelte';
	import Lifecycle from './Lifecycle.svelte';

	let {
		analysis,
		phase,
		phases,
		selected,
		collapsed,
		navigate,
		select,
		toggle,
		add,
		editHook,
		change
	}: {
		analysis: Analysis;
		phase?: BuilderNode;
		phases: BuilderNode[];
		selected: string;
		collapsed: string[];
		navigate: (phase?: BuilderNode) => void;
		select: (id: string, ids?: string[]) => void;
		toggle: (node: BuilderNode) => void;
		add: (kind: 'phase' | 'stage' | 'move', owner?: BuilderNode) => void;
		editHook: (id: string, field: RuleKey) => void;
		change: (id: string, action: Change) => void;
	} = $props();
	const project = $derived(analysis.project);
	// Phase.next belongs to the lifecycle outside the turn diagram.
	const diagram = $derived(
		phase
			? { ...project, edges: project.edges.filter((edge) => edge.id !== `${phase.id}/next`) }
			: project
	);
	let width = $state(1);
	let height = $state(1);
	let available = $state(1);
	let room = $state(1);
	let scale = $state<number>();
	let drag: { x: number; y: number } | undefined;
	const fit = $derived(Math.min(1, (available - 48) / width, (room - 108) / height));
	const zoom = $derived(scale ?? Math.max(0.65, fit));
</script>

<div class="relative min-h-0 flex-1">
	<div
		class="bg-muted/25 h-full cursor-grab overflow-auto active:cursor-grabbing"
		style="background-image:radial-gradient(var(--border) 1px, transparent 1px);background-size:18px 18px"
		role="group"
		aria-label="Diagram"
		bind:clientWidth={available}
		bind:clientHeight={room}
		onpointerdown={(e) => {
			if (
				e.pointerType === 'touch' ||
				e.button !== 0 ||
				(e.target as Element).closest('button,select,label,input,a')
			)
				return;
			drag = {
				x: e.clientX + e.currentTarget.scrollLeft,
				y: e.clientY + e.currentTarget.scrollTop
			};
			e.currentTarget.setPointerCapture(e.pointerId);
		}}
		onlostpointercapture={() => (drag = undefined)}
		onpointermove={(e) => {
			if (drag && e.buttons === 1) e.currentTarget.scrollTo(drag.x - e.clientX, drag.y - e.clientY);
		}}
	>
		<div class="flex min-h-full w-max min-w-full p-5 pb-20">
			<div
				class="m-auto overflow-clip [overflow-clip-margin:1rem]"
				style:width={`${width * zoom}px`}
				style:height={`${height * zoom}px`}
			>
				<div
					class="w-max origin-top-left select-none"
					style:transform={`scale(${zoom})`}
					bind:offsetWidth={width}
					bind:offsetHeight={height}
				>
					<Lifecycle {analysis} {phase} {selected} {select} {navigate} {editHook} {change}>
						<Diagram
							insideTurn
							project={diagram}
							{phases}
							{phase}
							{collapsed}
							{selected}
							{navigate}
							{add}
							{toggle}
							inspect={(node, settings) => {
								if (settings) navigate(node);
								select(settings ? (phaseTurn(project, node.id)?.id ?? node.id) : node.id);
							}}
							inspectEdges={(edges) => {
								const ids = edges.map((edge) => edge.id);
								const entry = findNode(project, edges[0].source);
								if (entry?.kind === 'turn') select(entry.id);
								else select(ids[0], ids);
							}}
						/>
					</Lifecycle>
				</div>
			</div>
		</div>
	</div>
	<div
		class="bg-background absolute right-4 bottom-4 flex items-center gap-1 rounded-lg border p-1 shadow-sm"
	>
		<Button
			size="icon-sm"
			variant="ghost"
			aria-label="Zoom out"
			disabled={zoom <= 0.2}
			onclick={() => (scale = Math.max(0.2, zoom - 0.1))}><Minus /></Button
		>
		<Button size="sm" variant="ghost" title="Actual size" onclick={() => (scale = 1)}
			>{Math.round(zoom * 100)}%</Button
		>
		<Button
			size="icon-sm"
			variant="ghost"
			aria-label="Zoom in"
			disabled={zoom >= 2}
			onclick={() => (scale = Math.min(2, zoom + 0.1))}><Plus /></Button
		>
		<Button
			size="icon-sm"
			variant="ghost"
			aria-label="Fit diagram"
			onclick={() => (scale = Math.max(0.05, fit))}><Fullscreen /></Button
		>
	</div>
</div>
