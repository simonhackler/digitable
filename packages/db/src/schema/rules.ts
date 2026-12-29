import { sql } from 'drizzle-orm';
import {
	check,
	customType,
	index,
	integer,
	json,
	pgTable,
	text,
	timestamp,
	unique,
	uuid
} from 'drizzle-orm/pg-core';
import type { RulesLayout, RulesSetup } from '@svg-table/table/rules';
import { projects } from './projects';

const bytea = customType<{ data: Buffer }>({ dataType: () => 'bytea' });
const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow();

export type Raster = { width: number; height: number; size: number };
export type StagedSlot = {
	cardId?: string;
	side: 'front' | 'back' | 'background';
	digest: string;
	size: number;
	reuse?: Raster;
};

// Reserve before PUT. A successful publication promotes its archive and
// normalized images to permanent objects in the same commit as the invite.
export const rulesObjects = pgTable(
	'rules_object',
	{
		key: text('key').primaryKey(),
		expiresAt: timestamp('expires_at', { withTimezone: true })
	},
	(t) => [index('rules_object_expiry').on(t.expiresAt)]
);

export const rulesArtwork = pgTable(
	'rules_artwork',
	{
		id: uuid('id').primaryKey().defaultRandom(),
		ownerId: text('owner_id').notNull(),
		projectId: text('project_id')
			.notNull()
			.references(() => projects.id),
		checkpointId: text('checkpoint_id').notNull(),
		expectedDigest: text('expected_digest').notNull(),
		slots: json('slots').$type<StagedSlot[]>().notNull(),
		createdAt: createdAt()
	},
	(t) => [index('rules_artwork_created').on(t.createdAt)]
);

export type SubmissionState = 'queued' | 'building' | 'checking' | 'ready' | 'failed';
export const rulesSubmissions = pgTable(
	'rules_submission',
	{
		id: uuid('id').primaryKey().defaultRandom(),
		ownerId: text('owner_id').notNull(),
		key: text('key').notNull(),
		fingerprint: text('fingerprint').notNull(),
		passwordHash: text('password_hash'),
		projectId: text('project_id')
			.notNull()
			.references(() => projects.id),
		checkpointId: text('checkpoint_id').notNull(),
		expectedDigest: text('expected_digest').notNull(),
		artworkId: uuid('artwork_id').references(() => rulesArtwork.id),
		archiveDigest: text('archive_digest').notNull(),
		state: text('state').$type<SubmissionState>().notNull().default('queued'),
		stage: text('stage'),
		code: text('code'),
		lease: uuid('lease'),
		availableAt: timestamp('available_at', { withTimezone: true }).notNull().defaultNow(),
		attempts: integer('attempts').notNull().default(0),
		createdAt: createdAt()
	},
	(t) => [
		unique('rules_submission_owner_key').on(t.ownerId, t.key),
		index('rules_submission_queue')
			.on(t.availableAt)
			.where(sql`${t.state} in ('queued','building','checking')`),
		index('rules_submission_created').on(t.createdAt)
	]
);

export type RulesManifest = {
	version: 1;
	protocol: 1;
	checkpoint: 1;
	id: string;
	projectId: string | null;
	checkpointId: string;
	pinDigest: string;
	archiveDigest: string;
	game: string;
	minPlayers: number;
	maxPlayers: number;
	setupDigest: string;
	layoutDigest: string;
	images: Record<string, Raster>;
	background: string | null;
	bundleDigest: string;
	builderDigest: string;
	runnerDigest: string;
};

export const rulesBundles = pgTable(
	'rules_bundle',
	{
		digest: text('digest').primaryKey(),
		bytes: bytea('bytes').notNull()
	},
	(t) => [check('rules_bundle_size', sql`octet_length(${t.bytes}) between 1 and 4194304`)]
);

// Use json (not jsonb) for private game state: iteration order can affect
// gameplay, and checkpoint restoration must preserve the exact JSON value.
export const rulesPublications = pgTable(
	'rules_publication',
	{
		id: uuid('id').primaryKey(),
		projectId: text('project_id').references(() => projects.id),
		projectName: text('project_name').notNull(),
		pin: json('pin').notNull(),
		manifest: json('manifest').$type<RulesManifest>().notNull(),
		manifestDigest: text('manifest_digest').notNull(),
		bundleDigest: text('bundle_digest')
			.notNull()
			.references(() => rulesBundles.digest),
		setup: json('setup').$type<RulesSetup>().notNull(),
		layout: json('layout').$type<RulesLayout>().notNull(),
		revokedAt: timestamp('revoked_at', { withTimezone: true }),
		createdAt: createdAt()
	},
	(t) => [index('rules_publication_project').on(t.projectId)]
);
