import type { ProjectSnapshot } from '$lib/collaboration';
import { componentDataTable } from '$lib/collaboration/component-data';

// Use the original sheet, including rule columns that aren't part of the SVG.
export function cardFields(snapshot: ProjectSnapshot, deck: string) {
	const sheet = snapshot.member('component-data', `components/${deck}/data.csv`);
	const fields = new Map<string, Record<string, string>>();
	if (!sheet) return fields;
	const { header, data } = componentDataTable(sheet.document);
	for (const row of data) {
		fields.set(row[0], Object.fromEntries(header.map((key, index) => [key, row[index]])));
	}
	return fields;
}
