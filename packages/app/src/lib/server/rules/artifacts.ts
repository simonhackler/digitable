import { DeleteObjectsCommand, GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { fail, readWire } from './request';
import { and, eq, inArray, lt, notExists, sql } from 'drizzle-orm';
import { db } from '@svg-table/db/client';
import { publicationLimits } from '@digitable/project';
import { sha256 } from '@svg-table/db/rules';
import { rulesArtwork, rulesObjects, rulesSubmissions as jobs } from '@svg-table/db/schema';
import { ensureBucketOnce, getS3Config } from '../playtest-storage';
import { active } from './access';
import { artworkLimits } from '$lib/playtests/publication-contract';
import { isPublicationDigest } from '@digitable/project/identifiers';

type Kind = 'stage' | 'archive' | 'art';
const limit = {
	stage: artworkLimits.imageBytes,
	archive: publicationLimits.archive,
	art: artworkLimits.imageBytes
};

export function objectKey(kind: Kind, digest: string) {
	if (!isPublicationDigest(digest)) throw new Error('Invalid artifact digest');
	return `rules/v1/${kind}/${digest}`;
}

let storage: ReturnType<typeof getS3Config> | undefined;
export async function readObject(kind: Kind, digest: string, signal: AbortSignal) {
	const { bucket, client } = (storage ??= getS3Config());
	const key = objectKey(kind, digest);
	const deadline = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
	const result = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }), {
		abortSignal: deadline
	});
	const size = result.ContentLength;
	const stream = result.Body?.transformToWebStream();
	if (!stream) throw new Error('Missing artifact');
	try {
		if (!size || size > limit[kind]) throw new Error('Invalid artifact size');
		deadline.throwIfAborted();
		const bytes = await readWire(
			new Response(stream),
			size,
			(until) => until(null, size),
			deadline
		);
		if (bytes.length !== size || sha256(bytes) !== digest) throw new Error('Corrupt artifact');
		return bytes;
	} finally {
		await stream.cancel().catch(() => {});
	}
}

export async function writeObject(kind: Kind, bytes: Uint8Array, signal: AbortSignal) {
	if (!bytes.byteLength || bytes.byteLength > limit[kind]) fail(413, 'limit');
	const digest = sha256(bytes);
	const key = objectKey(kind, digest);
	// Staging lives 2h, jobs at most 30m. A fresh reservation always
	// outlives both. Row locking serializes re-use with an in-flight GC.
	const expiry = sql`clock_timestamp() + interval '4 hours'`;
	await db
		.insert(rulesObjects)
		.values({ key, expiresAt: expiry })
		.onConflictDoUpdate({
			target: rulesObjects.key,
			set: { expiresAt: expiry },
			setWhere: sql`${rulesObjects.expiresAt} is not null`
		});
	await ensureBucketOnce();
	const { bucket, client } = (storage ??= getS3Config());
	await client.send(
		new PutObjectCommand({
			Bucket: bucket,
			Key: key,
			Body: bytes,
			ContentType: 'application/octet-stream',
			CacheControl: 'private, no-store'
		}),
		{ abortSignal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]) }
	);
	await readObject(kind, digest, signal);
	return digest;
}

export async function collectArtifacts() {
	await db
		.delete(rulesArtwork)
		.where(
			and(
				lt(rulesArtwork.createdAt, sql`now() - interval '2 hours'`),
				notExists(db.select({ id: jobs.id }).from(jobs).where(eq(jobs.artworkId, rulesArtwork.id)))
			)
		);
	// Published keys never expire. Protect live staging and pending archives
	// independently of their TTL (e.g. after a long consumer outage). Keep
	// each lock until S3 acknowledges deletion so PUT cannot overtake DELETE.
	await db.transaction(async (tx) => {
		const rows = await tx
			.select({ Key: rulesObjects.key })
			.from(rulesObjects)
			.where(
				and(
					lt(rulesObjects.expiresAt, sql`now()`),
					sql`${rulesObjects.key} not in (
				select 'rules/v1/archive/' || ${jobs.archiveDigest} from ${jobs} where ${active}
				union all
				select 'rules/v1/stage/' || (slot->>'digest') from ${rulesArtwork},
					json_array_elements(${rulesArtwork.slots}) as slot
				where slot->'reuse' is null
			)`
				)
			)
			.orderBy(rulesObjects.expiresAt)
			.limit(256)
			.for('update', { skipLocked: true });
		if (!rows.length) return;
		if (rows.some(({ Key }) => !/^rules\/v1\/(stage|art|archive)\/[a-f0-9]{64}$/.test(Key)))
			throw new Error('Invalid artifact key');
		const { bucket, client } = (storage ??= getS3Config());
		const result = await client.send(
			new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects: rows } }),
			{
				abortSignal: AbortSignal.timeout(5000)
			}
		);
		if (result.Errors?.length) throw new Error('Incomplete rules cleanup');
		await tx.delete(rulesObjects).where(
			inArray(
				rulesObjects.key,
				rows.map(({ Key }) => Key)
			)
		);
	});
}
