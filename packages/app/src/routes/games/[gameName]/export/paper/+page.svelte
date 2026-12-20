<script lang="ts">
	import ExportPages from '../export-pages.svelte';
	import { requireParam } from '$lib/utils/assert';
	import { getRouteDocuments } from '../../../context';
	import { loadSnapshotImagePaths } from '../../data-loader';
	import { generateSvg } from '../../svg-helpers';
	import { exportDecks } from '../decks';

	const projectName = requireParam('gameName');
	const { snapshot } = getRouteDocuments<import('./$types').PageData['exportNeeds']>();
	const projects = await Promise.all(
		exportDecks(snapshot).map(async (deck) => {
			const images = await loadSnapshotImagePaths(
				{ cols: deck.cols, data: deck.rows },
				snapshot,
				projectName
			);
			return {
				name: deck.name,
				svgsFront: deck.rows.map((row) => generateSvg(deck.front, deck.headers, row, images)),
				svgsBack: deck.rows.map((row) =>
					generateSvg(deck.back, deck.headers, row, images, { columnPrefix: 'back_' })
				)
			};
		})
	);
</script>

<ExportPages {projects} />
