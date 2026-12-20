import { createCardRenderer, createFaceLoader } from '$lib/card-renderer';
import type { ProjectSnapshot } from '$lib/collaboration';
import { joinFsPath, type FsDir } from '$lib/components/file-browser/adapters/adapter';
import { assert } from '$lib/utils/assert';
import { exportDecks } from '../decks';
import { aspectRatio, prepareFace } from './svg';

const WIDTH = 4096;
const COLUMNS = 10;
const CAPACITY = 70;
const BATCH = 4;

async function createExportRun(fs: FsDir, project: string) {
	const date = new Date();
	const pad = (n: number) => String(n).padStart(2, '0');
	const day = [date.getFullYear(), pad(date.getMonth() + 1), pad(date.getDate())].join('-');
	const time = [date.getHours(), date.getMinutes(), date.getSeconds()].map(pad).join('-');
	const timestamp = `${day}_${time}`;
	const existing = await fs.list(joinFsPath(project, 'tts-export'));
	if (existing.error && existing.error.name !== 'NotFoundError') throw existing.error;
	const names = new Set(existing.data?.map((entry) => entry.name));
	let folder = timestamp;
	for (let i = 2; names.has(folder); i++) folder = `${timestamp}-${i}`;
	const path = joinFsPath('tts-export', folder);
	const destination = joinFsPath(project, path);
	const dir = await fs.ensureDir(destination);
	if (dir.error) throw dir.error;
	return { dir: dir.data, path, destination };
}

export async function exportTts(
	project: string,
	snapshot: ProjectSnapshot,
	fs: FsDir,
	canvas: HTMLCanvasElement,
	signal: AbortSignal,
	progress: (message: string, value: number) => void
) {
	const decks = exportDecks(snapshot);
	assert(decks.length, 'No cards to export.');
	const run = await createExportRun(fs, project);
	const renderer = createCardRenderer(project, snapshot);
	const ctx = canvas.getContext('2d');
	assert(ctx, 'Could not create the TTS canvas.');
	const total = decks.reduce((sum, deck) => sum + 2 * deck.rows.length, 0);
	const objects = [];
	let completed = 0;
	let index = 1;
	canvas.width = WIDTH;

	for (const deck of decks) {
		const ids: number[] = [];
		const custom: Record<string, object> = {};

		const writeSheet = async (
			side: 'front' | 'back',
			file: string,
			rows: string[][],
			height: number
		) => {
			signal.throwIfAborted();
			const template = deck[side];
			const w = WIDTH / COLUMNS;
			const h = w * aspectRatio(template);
			canvas.height = Math.ceil(h * height);
			// Keep rendered faces for one sheet only. Artwork is shared across sheets.
			const face = createFaceLoader(
				template,
				deck.headers,
				side === 'front' ? '' : 'back_',
				(svg) => {
					prepareFace(svg, w, h);
					return renderer.render(svg);
				}
			);
			for (let i = 0; i < rows.length; i += BATCH) {
				progress(`Exporting ${file}`, completed / total);
				// Yield even when every face in the batch was cached.
				await new Promise((resolve) => setTimeout(resolve, 0));
				signal.throwIfAborted();
				const faces = await Promise.all(rows.slice(i, i + BATCH).map(face));
				signal.throwIfAborted();
				for (const [offset, image] of faces.entries()) {
					const slot = i + offset;
					ctx.drawImage(image, (slot % COLUMNS) * w, Math.floor(slot / COLUMNS) * h, w, h);
				}
				completed += faces.length;
			}
			progress(`Saving ${file}`, completed / total);
			const png = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
			assert(png, `Could not encode ${file}.`);
			signal.throwIfAborted();
			const written = await run.dir.write(file, png);
			if (written.error) throw written.error;
		};

		for (let start = 0; start < deck.rows.length; start += CAPACITY) {
			const rows = deck.rows.slice(start, start + CAPACITY);
			const name = `${deck.name}_${start}_${start + CAPACITY}`;
			const height = Math.max(2, Math.ceil(rows.length / COLUMNS));
			const front = `${name}_sheet.png`;
			const back = `${name}_back_sheet.png`;

			await writeSheet('front', front, rows, height);
			await writeSheet('back', back, rows, height);

			custom[index] = {
				FaceURL: joinFsPath(run.path, front),
				BackURL: joinFsPath(run.path, back),
				NumWidth: COLUMNS,
				NumHeight: height,
				BackIsHidden: false,
				UniqueBack: true,
				Type: 0
			};
			for (let i = 0; i < rows.length; i++) ids.push(index * 100 + i);
			index++;
		}
		objects.push({
			Name: 'Deck',
			Nickname: deck.name,
			Transform: {
				posX: 3 * objects.length,
				posY: 3,
				posZ: 0,
				rotX: 0,
				rotY: 180,
				rotZ: 0,
				scaleX: 1,
				scaleY: 1,
				scaleZ: 1
			},
			DeckIDs: ids,
			CustomDeck: custom,
			ContainedObjects: [],
			LuaScript: '',
			LuaScriptState: '',
			GUID: Math.random().toString(36).slice(2, 6)
		});
	}
	signal.throwIfAborted();
	const save = await run.dir.write(
		`${project}.json`,
		JSON.stringify({ ObjectStates: objects }, null, 2)
	);
	if (save.error) throw save.error;
	return run.destination;
}
