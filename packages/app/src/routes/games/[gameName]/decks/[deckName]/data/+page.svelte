<script lang="ts">
	import { page } from '$app/state';
	import { Button } from '$lib/components/ui/button';
	import { getActiveProjectContext } from '../../../../context';
	import { loadSvgTemplate } from '../../../svg-helpers';
	import SvgDataEditor from './svg-data-editor.svelte';

	const currentProject = $derived(page.params.gameName);
	const currentCard = $derived(page.params.deckName);

	let { data }: import('./$types').PageProps = $props();
	const project = getActiveProjectContext();
	const documents = $derived(await project.session.require(data.componentNeeds));
	const templateFront = $derived(documents.front.svg ? loadSvgTemplate(documents.front.svg) : null);
	const templateBack = $derived(documents.back.svg ? loadSvgTemplate(documents.back.svg) : null);
	const editorPath = $derived(`/games/${currentProject}/decks/${currentCard}/editor`);
</script>

{#if templateFront && templateBack}
	<SvgDataEditor
		svgTemplateFront={templateFront}
		svgTemplateBack={templateBack}
		dataMember={documents.data}
	></SvgDataEditor>
{:else}
	<div
		class="mx-auto flex min-h-80 max-w-xl flex-col items-center justify-center gap-3 p-6 text-center"
	>
		<h1 class="text-xl font-semibold">SVG templates missing</h1>
		<p class="text-muted-foreground text-sm">
			Add front and back SVGs in the Layout editor before editing spreadsheet data.
		</p>
		<Button href={editorPath}>Open Layout editor</Button>
	</div>
{/if}
