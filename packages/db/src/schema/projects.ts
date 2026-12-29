import { pgTable, text, primaryKey, timestamp } from 'drizzle-orm/pg-core';
import { user } from './auth';

// The first 16 bytes of every document ID identify its owning project.
export const projects = pgTable('project', {
	id: text('id').primaryKey(),
	historyUrl: text('history_url').notNull().unique(),
	ownerId: text('owner_id')
		.notNull()
		.references(() => user.id, { onDelete: 'restrict' }),
	disabledAt: timestamp('disabled_at', { withTimezone: true })
});

export const projectMembers = pgTable(
	'project_member',
	{
		projectId: text('project_id')
			.notNull()
			.references(() => projects.id, { onDelete: 'cascade' }),
		userId: text('user_id')
			.notNull()
			.references(() => user.id, { onDelete: 'cascade' })
	},
	(table) => [primaryKey({ columns: [table.projectId, table.userId] })]
);

export const projectInvitations = pgTable('project_invitation', {
	tokenHash: text('token_hash').primaryKey(),
	projectId: text('project_id')
		.notNull()
		.references(() => projects.id, { onDelete: 'cascade' }),
	expiresAt: timestamp('expires_at', { withTimezone: true }).notNull()
});
