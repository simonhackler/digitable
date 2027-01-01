import { json } from '@sveltejs/kit';
import z from 'zod';
import {
	checkpoint,
	decode,
	digest,
	fail,
	readWire,
	rulesHandler
} from '$lib/server/rules/request';
import { checkArtworkCapacity, stage } from '$lib/server/rules/artwork';
import { artworkLimits, slotKey, type ArtworkReference } from '$lib/playtests/publication-contract';

const mib = 1024 ** 2;
const slot = {
	cardId: z.string().min(1).max(128).optional(),
	side: z.enum(['front', 'back', 'background'])
};
const entry = z.union([
	z.strictObject({ ...slot, part: z.string().regex(/^(?!manifest$)[\w-]{1,64}$/) }),
	z.strictObject({ ...slot, digest })
]);
const manifestSchema = z.strictObject({ ...checkpoint, entries: z.array(z.unknown()).min(1) });

// Accept the browser FormData subset only: one text field, then named WebP
// blobs. Never interpret filenames, transfer encodings or nested multipart.
const contentType = /^multipart\/form-data;\s*boundary=(?:"([\w.-]{1,70})"|([\w.-]{1,70}))$/i;
const first = /^content-disposition: *form-data; *name="([^"]*)"$/i;
const image =
	/^content-disposition: *form-data; *name="([\w-]{1,64})"; *filename="[\w.-]{1,128}"\r\ncontent-type: *image\/webp$/i;

export const POST = rulesHandler('artwork', async (userId, { request }) => {
	const match = contentType.exec(request.headers.get('content-type') ?? '');
	if (!match) fail(415, 'invalid_request');
	const boundary = `--${match[1] ?? match[2]}`;
	const upload = await readWire(request, 9 * mib, async (until) => {
		if (
			(await until('\r\n', 72)).toString('latin1') !== boundary ||
			first.exec((await until('\r\n\r\n', 4096)).toString('latin1'))?.[1] !== 'manifest'
		)
			fail(400, 'invalid_artwork');
		const marker = `\r\n${boundary}`;
		const { entries: raw, ...pin } = decode(await until(marker, 256 * 1024), manifestSchema);
		if (raw.length > artworkLimits.slots) fail(413, 'limit');
		const entries: ArtworkReference[] = [];
		const slots = new Set<string>();
		const missing = new Set<string>();
		const reused = new Set<string>();
		for (const value of raw) {
			const { data } = entry.safeParse(value);
			if (!data || (data.side === 'background') !== !data.cardId) fail(400, 'invalid_artwork');
			slots.add(slotKey(data));
			entries.push(data);
			if ('part' in data) missing.add(data.part);
			else reused.add(data.digest);
		}
		if (slots.size !== entries.length) fail(400, 'invalid_artwork');
		if (missing.size + reused.size > artworkLimits.images) fail(413, 'limit');
		await checkArtworkCapacity(userId, pin.projectId);

		const parts = new Map<string, Uint8Array>();
		let remaining = artworkLimits.totalBytes;
		for (;;) {
			const suffix = (await until('\r\n', 2, true)).toString('latin1');
			if (suffix === '--') break;
			if (suffix) fail(400, 'invalid_artwork');
			const name = image.exec((await until('\r\n\r\n', 4096)).toString('latin1'))?.[1];
			if (!name || !missing.delete(name)) fail(400, 'invalid_artwork');
			const bytes = await until(marker, Math.min(artworkLimits.imageBytes, remaining));
			if (!bytes.length) fail(400, 'invalid_artwork');
			remaining -= bytes.length;
			parts.set(name, bytes);
		}
		await until(null, 0);
		if (missing.size) fail(400, 'invalid_artwork');
		return { pin, entries, parts, references: reused };
	});
	return json({ artworkId: await stage(userId, upload) });
});
