<script lang="ts">
	import { requireParam } from '$lib/utils/assert';
	import { createDeckSideIndexState, setDeckSideIndexContext } from './svg-context.svelte';

	let { children }: import('./$types').LayoutProps = $props();

	const currentProject = $derived(requireParam('gameName'));
	const currentCard = $derived(requireParam('deckName'));
	const deckSideIndex = createDeckSideIndexState();
	setDeckSideIndexContext(deckSideIndex);

	$effect(() => {
		if (currentProject && currentCard) {
			deckSideIndex.sideIndex = 0;
		}
	});
</script>

{@render children()}
