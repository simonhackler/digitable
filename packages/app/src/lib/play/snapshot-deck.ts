import type { ProjectSnapshot } from '$lib/collaboration';
import { componentDataTable } from '$lib/collaboration/component-data';
import { svgFileMaterializer } from '$lib/collaboration/svg-file';

export function snapshotTable<T extends Element>(
	snapshot: ProjectSnapshot,
	parse: (source: string) => T
) {
	const member = snapshot.member('table-setup', 'setup/table.svg');
	if (!member) throw new Error('Save a table in Setup before playing.');
	return parse(svgFileMaterializer.serialize(member.document));
}

// Keep parsing injectable: the checkpoint verifier uses xmldom, while the
// browser keeps the same SVG elements for rendering after validation.
export function snapshotDeck<T extends Element>(
	snapshot: ProjectSnapshot,
	name: string,
	parse: (source: string) => T
) {
	function template(side: 'front' | 'back') {
		const path = `components/${name}/${side}.svg` as const;
		const member = snapshot.member('component-svg', path);
		if (!member) throw new Error(`Missing ${path}.`);
		return parse(svgFileMaterializer.serialize(member.document));
	}
	const member = snapshot.member('component-data', `components/${name}/data.csv`);
	if (!member) throw new Error(`Missing components/${name}/data.csv.`);
	const sheet = componentDataTable(member.document);
	// Preserve rule columns that aren't part of the SVG.
	const fields = new Map<string, Record<string, string>>();
	for (const row of sheet.data) {
		fields.set(row[0], Object.fromEntries(sheet.header.map((key, index) => [key, row[index]])));
	}
	return { name, front: template('front'), back: template('back'), sheet, fields };
}
