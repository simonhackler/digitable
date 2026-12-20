// One distinct color per playtest slot. Keep the first few well separated
// from one another and from the local blue selection outline.
const colors = [
	'#e11d48',
	'#0d9488',
	'#7c3aed',
	'#d97706',
	'#0891b2',
	'#c026d3',
	'#65a30d',
	'#ea580c',
	'#4f46e5',
	'#059669',
	'#be185d',
	'#a16207',
	'#0369a1',
	'#9333ea',
	'#15803d',
	'#b91c1c',
	'#0e7490',
	'#db2777',
	'#854d0e',
	'#4338ca'
];

export function playerColor(index: number) {
	return colors[index];
}
