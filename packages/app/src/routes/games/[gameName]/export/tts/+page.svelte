<script lang="ts">
	import { getAbortSignal } from 'svelte';
	import { extractErrorMessage } from 'wellcrafted/error';
	import { Progress } from '$lib/components/ui/progress';
	import { requireParam } from '$lib/utils/assert';
	import { getFileSystemContext, getRouteDocuments } from '../../../context';
	import { exportTts } from './export';

	const project = requireParam('gameName');
	const fs = getFileSystemContext();
	const { snapshot } = getRouteDocuments<import('./$types').PageData['exportNeeds']>();
	let message = $state('Preparing TTS export…');
	let value = $state(0);
	let phase = $state<'running' | 'finished' | 'failed'>('running');

	function start(canvas: HTMLCanvasElement) {
		const signal = getAbortSignal();
		void exportTts(project, snapshot, fs, canvas, signal, (status, fraction) => {
			message = status;
			value = fraction * 100;
		}).then(
			(path) => {
				message = `TTS export finished successfully! Saved to ${path}`;
				phase = 'finished';
			},
			(error) => {
				if (signal.aborted) return;
				message = `TTS export failed: ${extractErrorMessage(error)}`;
				phase = 'failed';
			}
		);
	}
</script>

<div class="m-4 flex flex-col items-center gap-3">
	{#if phase === 'failed'}
		<p role="alert" class="text-destructive">{message}</p>
	{:else}
		<Progress {value} class="w-3/5" />
		<p role="status" class="text-lg">{message}</p>
	{/if}
	{#if phase === 'running'}
		<canvas
			{@attach start}
			aria-label="TTS sheet preview"
			class="max-h-[75vh] max-w-full rounded-lg border bg-white shadow-sm"
		></canvas>
	{/if}
</div>
