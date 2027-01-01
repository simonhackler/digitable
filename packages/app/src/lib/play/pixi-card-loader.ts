import { Texture } from 'pixi.js';
import { createCardRenderer } from '$lib/card-renderer';
import type { ProjectSnapshot } from '$lib/collaboration';
import { browserDeck, deckCards } from './browser-deck';
import { joinFsPath, type FsDir } from '$lib/components/file-browser/adapters/adapter';
import { COMPONENTS_DIR } from '$lib/workspace/project-layout';
import { loadSpreadsheetData } from '../../routes/games/[gameName]/data-loader';
import { getSvgDataMap, loadSvgTemplate } from '../../routes/games/[gameName]/svg-helpers';

export function createCardLoader(projectName: string, source: FsDir | ProjectSnapshot) {
	const renderer = createCardRenderer(projectName, source);
	const textures = new Set<Promise<Texture>>();

	function texture(svg: SVGSVGElement) {
		const pending = renderer.render(svg, true).then((canvas) => Texture.from(canvas, true));
		textures.add(pending);
		return pending;
	}

	async function load(cardName: string) {
		if ('rootUrl' in source) return deckCards(browserDeck(source, cardName), texture);
		const directory = source;
		async function template(side: 'front' | 'back') {
			const path = `${COMPONENTS_DIR}/${cardName}/${side}.svg` as const;
			const file = await directory.readText(joinFsPath(projectName, path));
			if (file.error) throw new Error(file.error.message);
			return loadSvgTemplate(file.data);
		}
		const [front, back] = await Promise.all([template('front'), template('back')]);
		const columns = getSvgDataMap(front, back);
		const sheet = await loadSpreadsheetData(columns, projectName, cardName, source);
		if (sheet.error) throw new Error(sheet.error.message);
		const headers = sheet.data.cols.map((column) => column.title as string);
		return deckCards({ front, back, headers, rows: sheet.data.data, fields: new Map() }, texture);
	}
	return {
		load,
		destroy() {
			for (const texture of textures)
				void texture.then(
					(value) => value.destroy(true),
					() => {}
				);
			textures.clear();
			renderer.destroy();
		}
	};
}
