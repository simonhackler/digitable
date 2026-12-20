import { Texture } from 'pixi.js';
import { createCardRenderer, createFaceLoader } from '$lib/card-renderer';
import { decodeText, serializeProjectMember, type ProjectSnapshot } from '$lib/collaboration';
import { joinFsPath, type FsDir } from '$lib/components/file-browser/adapters/adapter';
import { COMPONENTS_DIR } from '$lib/workspace/project-layout';
import {
	loadSpreadsheetData,
	loadSpreadsheetDataFromDocument
} from '../../routes/games/[gameName]/data-loader';
import { getSvgDataMap, loadSvgTemplate } from '../../routes/games/[gameName]/svg-helpers';
import type { ParsedSvg } from './initComponent';

export function createCardLoader(projectName: string, source: FsDir | ProjectSnapshot) {
	const renderer = createCardRenderer(projectName, source);
	const textures = new Set<Promise<Texture>>();

	function texture(svg: SVGSVGElement) {
		const pending = renderer.render(svg, true).then((canvas) => Texture.from(canvas, true));
		textures.add(pending);
		return pending;
	}

	async function load(cardName: string): Promise<ParsedSvg[]> {
		async function template(side: 'front' | 'back') {
			const path = `${COMPONENTS_DIR}/${cardName}/${side}.svg` as const;
			if ('rootUrl' in source) {
				const member = source.member('component-svg', path);
				if (!member) throw new Error(`Missing SVG template ${path}.`);
				return loadSvgTemplate(
					decodeText(serializeProjectMember('component-svg', member.document))
				);
			}
			const file = await source.readText(joinFsPath(projectName, path));
			if (file.error) throw new Error(file.error.message);
			return loadSvgTemplate(file.data);
		}
		const [front, back] = await Promise.all([template('front'), template('back')]);
		const columns = getSvgDataMap(front, back);
		const sheet =
			'rootUrl' in source
				? loadSpreadsheetDataFromDocument(
						columns,
						cardName,
						source.member('component-data', `components/${cardName}/data.csv`)?.document
					)
				: await loadSpreadsheetData(columns, projectName, cardName, source);
		if (sheet.error) throw new Error(sheet.error.message);
		const headers = sheet.data.cols.map((column) => column.title as string);
		const id = headers.indexOf('id');
		const box = front.viewBox.baseVal;
		const width = box.width || parseFloat(front.getAttribute('width') ?? '') || 1;
		const height = box.height || parseFloat(front.getAttribute('height') ?? '') || 1;
		const frontFace = createFaceLoader(front, headers, '', texture);
		const backFace = createFaceLoader(back, headers, 'back_', texture);
		return sheet.data.data.map((row) => ({
			id: row[id],
			width,
			height,
			front: () => frontFace(row),
			back: () => backFace(row)
		}));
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
