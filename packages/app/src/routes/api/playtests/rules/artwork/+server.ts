import { error, json } from '@sveltejs/kit';
import { db } from '@svg-table/db/client';
import { rulesArtwork } from '@svg-table/db/schema';
import { count, gt, sql } from 'drizzle-orm';
import z from 'zod';
import { checkpoint, decode, digest, readWire, rulesHandler } from '$lib/server/rules-request';
import { assertPublisher, stage } from '$lib/server/rules-store';

const mib = 1024 ** 2;
const entry = z.strictObject({
	cardId: z.string().min(1).max(128).optional(),
	side: z.enum(['front', 'back', 'background']),
	part: z
		.string()
		.regex(/^[\w-]{1,64}$/)
		.optional(),
	digest: digest.optional()
});
const manifestSchema = z.strictObject({ ...checkpoint, entries: z.array(z.unknown()).min(1) });

// Accept the browser FormData subset only: one text field, then named WebP
// blobs. Never interpret filenames, transfer encodings or nested multipart.
const contentType = /^multipart\/form-data;\s*boundary=(?:"([\w.-]{1,70})"|([\w.-]{1,70}))$/i;
const first = /^content-disposition: *form-data; *name="([^"]*)"$/i;
const image =
	/^content-disposition: *form-data; *name="([\w-]{1,64})"; *filename="[\w.-]{1,128}"\r\ncontent-type: *image\/webp$/i;

export const POST = rulesHandler('artwork', async (userId, { request }) => {
	const match = contentType.exec(request.headers.get('content-type') ?? '');
	if (!match) error(415, 'Expected multipart/form-data');
	const boundary = `--${match[1] ?? match[2]}`;
	const { manifest, parts } = await readWire(request, 9 * mib, async (until) => {
		if (
			(await until('\r\n', 72)).toString('latin1') !== boundary ||
			first.exec((await until('\r\n\r\n', 4096)).toString('latin1'))?.[1] !== 'manifest'
		)
			error(400, 'Expected manifest first');
		const marker = `\r\n${boundary}`;
		const { entries: raw, ...pin } = decode(await until(marker, 256 * 1024), manifestSchema);
		if (raw.length > 4096) error(413, 'Too many slots');
		const entries = [];
		const slots = new Set<string>();
		const missing = new Set<string>();
		const reused = new Set<string>();
		for (const value of raw) {
			const parsed = entry.safeParse(value);
			if (!parsed.success) error(400, 'invalid_artwork');
			const { side, cardId, part, digest } = parsed.data;
			const slot = JSON.stringify([side, cardId]);
			if (
				slots.has(slot) ||
				(side === 'background') !== !cardId ||
				!!part === !!digest ||
				part === 'manifest'
			)
				error(400, 'invalid_artwork');
			slots.add(slot);
			entries.push(parsed.data);
			if (part) missing.add(part);
			if (digest) reused.add(digest);
		}
		if (missing.size + reused.size > 256) error(413, 'Too many images');
		await assertPublisher(userId, pin.projectId);
		// Reject exhausted hourly quotas before reading images. stage() repeats
		// the check under its transaction lock to cover concurrent uploads.
		const [usage] = await db
			.select({
				total: count(),
				owner: sql<number>`count(*) filter (where ${rulesArtwork.ownerId} = ${userId})`.mapWith(
					Number
				)
			})
			.from(rulesArtwork)
			.where(gt(rulesArtwork.createdAt, sql`now() - interval '1 hour'`));
		if (usage.owner >= 20 || usage.total >= 128) error(429, 'Artwork quota exceeded.');

		const parts = new Map<string, Uint8Array>();
		let remaining = 8 * mib;
		for (;;) {
			const suffix = (await until('\r\n', 2, true)).toString('latin1');
			if (suffix === '--') break;
			if (suffix) error(400, 'Invalid boundary');
			const name = image.exec((await until('\r\n\r\n', 4096)).toString('latin1'))?.[1];
			if (!name || !missing.delete(name)) error(400, 'Unexpected artwork part');
			const bytes = await until(marker, Math.min(4 * mib, remaining));
			if (!bytes.length) error(400, 'Empty artwork part');
			remaining -= bytes.length;
			parts.set(name, bytes);
		}
		await until(null, 0);
		if (missing.size) error(400, 'Missing artwork part');
		return { manifest: { ...pin, entries }, parts };
	});
	return json({ artworkId: await stage(userId, manifest, parts) });
});
