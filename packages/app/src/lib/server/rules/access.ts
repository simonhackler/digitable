import { fail } from './request';
import { and, eq, inArray, isNull, sql, type SQL } from 'drizzle-orm';
import { db } from '@svg-table/db/client';
import { projects, rulesSubmissions as jobs } from '@svg-table/db/schema';

export type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
export const active = inArray(jobs.state, ['queued', 'building', 'checking']);
export const countIf = (condition: SQL) =>
	sql<number>`count(*) filter (where ${condition})`.mapWith(Number);

export async function assertPublisher(
	userId: string,
	projectId: string,
	tx: Transaction | typeof db = db
) {
	if (process.env.RULES_ENABLED !== '1') fail(503, 'unavailable');
	// Match the checkpoint exporter. Hold a share lock through admission /
	// commit so disabling sharing cannot race either decision.
	const [project] = await tx
		.select({ id: projects.id })
		.from(projects)
		.where(
			and(eq(projects.id, projectId), eq(projects.ownerId, userId), isNull(projects.disabledAt))
		)
		.for('share');
	if (!project) fail(403, 'forbidden');
}
