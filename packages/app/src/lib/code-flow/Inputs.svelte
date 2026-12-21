<script lang="ts">
	import { Plus, Trash2 } from '@lucide/svelte';
	import { inputTypes, type Choice } from '$lib/code-flow/inputs';
	import { Button } from '$lib/components/ui/button';
	import { Input } from '$lib/components/ui/input';
	import { Label } from '$lib/components/ui/label';
	import { Textarea } from '$lib/components/ui/textarea';

	let {
		choices,
		save
	}: {
		choices?: Choice[];
		save: (input: Choice, removeInput?: boolean) => void;
	} = $props();

	const prefix = $props.id();
	const bounds = ['min', 'max'] as const;

	function add() {
		let n = 1;
		while (choices?.some((choice) => choice.key === `input${n}`)) n++;
		save({ key: `input${n}`, label: `Choice ${n}`, type: 'string' });
	}
</script>

<section class="grid min-w-0 grid-cols-1 gap-2 border-t pt-3">
	<h3 class="text-sm font-semibold">Player inputs</h3>
	{#if choices}
		{#each choices as choice, i (choice.key)}
			{@const id = `${prefix}-${i}`}
			<fieldset class="bg-muted/30 grid min-w-0 grid-cols-1 gap-2.5 rounded-lg border p-3">
				<legend class="sr-only">Input {i + 1}: {choice.label ?? choice.key}</legend>
				<div class="grid min-w-0 gap-1.5">
					<Label class="text-xs" for="{id}-label">Input label</Label>
					<Input
						id="{id}-label"
						class="h-8 px-2 text-sm"
						value={choice.label ?? choice.key}
						onchange={(e) => save({ ...choice, label: e.currentTarget.value })}
					/>
				</div>
				<div class="grid min-w-0 grid-cols-1 gap-1.5">
					<Label class="text-xs" for="{id}-type">Answer type</Label>
					<select
						id="{id}-type"
						class="border-input bg-background focus-visible:border-ring focus-visible:ring-ring/50 h-8 w-full min-w-0 rounded-md border px-2 text-sm shadow-xs outline-none focus-visible:ring-3 dark:scheme-dark"
						value={choice.type}
						onchange={(e) => {
							const type = e.currentTarget.value as Choice['type'];
							save({
								key: choice.key,
								label: choice.label,
								type,
								options: type === 'select' ? ['Option 1', 'Option 2'] : undefined
							});
						}}
					>
						{#each Object.entries(inputTypes) as [value, label] (value)}
							<option {value}>{label}</option>
						{/each}
					</select>
				</div>
				{#if choice.type === 'number' || choice.type === 'integer'}
					<div class="grid grid-cols-2 gap-2">
						{#each bounds as key (key)}
							<div class="grid min-w-0 gap-1.5">
								<Label class="text-xs" for="{id}-{key}"
									>{key === 'min' ? 'Minimum' : 'Maximum'}</Label
								>
								<Input
									id="{id}-{key}"
									class="h-8 px-2 text-sm"
									type="number"
									step={choice.type === 'integer' ? 1 : 'any'}
									value={choice[key]}
									onchange={(e) =>
										save({
											...choice,
											[key]: e.currentTarget.value ? e.currentTarget.valueAsNumber : undefined
										})}
								/>
							</div>
						{/each}
					</div>
				{:else if choice.type === 'component'}
					<div class="grid min-w-0 gap-1.5">
						<Label class="text-xs" for="{id}-source">Where to choose from</Label>
						<Input
							id="{id}-source"
							class="h-8 px-2 text-sm"
							placeholder="e.g. Your hand"
							value={choice.source ?? ''}
							onchange={(e) => save({ ...choice, source: e.currentTarget.value })}
						/>
					</div>
				{:else if choice.type === 'select'}
					<div class="grid min-w-0 grid-cols-1 gap-1.5">
						<Label class="text-xs" for="{id}-options">Options · one per line</Label>
						<Textarea
							id="{id}-options"
							class="bg-background max-h-48 min-h-20 resize-y px-2 text-sm"
							rows={3}
							value={choice.options?.join('\n') ?? ''}
							onchange={(e) => {
								const options = e.currentTarget.value
									.split('\n')
									.map((s) => s.trim())
									.filter(Boolean);
								save({ ...choice, options: [...new Set(options)] });
							}}
						/>
					</div>
				{/if}
				<Button
					size="xs"
					variant="ghost"
					class="text-destructive hover:bg-destructive/10 hover:text-destructive justify-self-end"
					onclick={() => save(choice, true)}
				>
					<Trash2 aria-hidden="true" />Remove input
				</Button>
			</fieldset>
		{/each}
		<Button variant="outline" size="sm" onclick={add}>
			<Plus aria-hidden="true" />Add input
		</Button>
	{:else}
		<p class="text-muted-foreground text-xs leading-relaxed">
			These inputs are managed by the implementation. Describe changes in the move rules.
		</p>
	{/if}
</section>
