import { createHash, randomBytes } from 'node:crypto';
import { isValidAutomergeUrl, parseAutomergeUrl } from '@automerge/automerge-repo';
import { db } from '@svg-table/db/client';
import { projects, projectInvitations, projectMembers, user } from '@svg-table/db/schema';
import { and, eq, gt, isNull, sql } from 'drizzle-orm';
import { error, json } from '@sveltejs/kit';

const hash = (token: string) => createHash('sha256').update(token).digest('hex');

export async function POST({ locals, request, url }) {
	if (!locals.user) error(401, 'Sign in to share projects.');
	if (request.headers.get('origin') !== url.origin) error(403, 'Invalid origin.');
	const userId = locals.user.id;
	const { action, historyUrl, token, memberId, claim } =
		(await request.json().catch(() => null)) ?? {};
	if (action === 'accept') {
		if (typeof token !== 'string' || !/^[\w-]{43}$/.test(token)) error(400, 'Invalid invitation.');
		return db.transaction(async (tx) => {
			// Lock in the same order as disabling sharing: project, then invitation.
			const match = eq(projectInvitations.tokenHash, hash(token));
			const [project] = await tx
				.select({ id: projects.id, ownerId: projects.ownerId, historyUrl: projects.historyUrl })
				.from(projects)
				.innerJoin(projectInvitations, eq(projects.id, projectInvitations.projectId))
				.where(and(match, isNull(projects.disabledAt)))
				.for('update', { of: projects });
			if (!project) error(403, 'Invitation expired or already used.');
			const [invitation] = await tx
				.delete(projectInvitations)
				.where(and(match, gt(projectInvitations.expiresAt, new Date())))
				.returning();
			if (!invitation) error(403, 'Invitation expired or already used.');
			if (project.ownerId !== userId) {
				await tx
					.insert(projectMembers)
					.values({ projectId: project.id, userId })
					.onConflictDoNothing();
			}
			return json({ historyUrl: project.historyUrl });
		});
	}
	if (typeof historyUrl !== 'string' || !isValidAutomergeUrl(historyUrl))
		error(400, 'Invalid history URL.');
	const parsed = parseAutomergeUrl(historyUrl);
	if (parsed.heads || parsed.path) error(400, 'Expected a project history.');
	const id = Buffer.from(parsed.binaryDocumentId.subarray(0, 16)).toString('hex');
	return db.transaction(async (tx) => {
		if (
			action === 'enable' &&
			typeof claim === 'string' &&
			/^[a-f0-9]{64}$/.test(claim) &&
			createHash('sha256').update(claim, 'hex').digest('hex').slice(0, 32) === id
		) {
			await tx.insert(projects).values({ id, historyUrl, ownerId: userId }).onConflictDoNothing();
		}
		const [project] = await tx.select().from(projects).where(eq(projects.id, id)).for('update');
		if (!project && action === 'status') return json({ role: 'local', members: [] });
		if (!project || project.historyUrl !== historyUrl) error(403, 'Project unavailable.');
		const members = eq(projectMembers.projectId, id);
		if (project.ownerId !== userId) {
			const [member] = await tx
				.select()
				.from(projectMembers)
				.where(and(members, eq(projectMembers.userId, userId)));
			if (!member || project.disabledAt || action !== 'status')
				error(403, 'Project access denied.');
			return json({ role: 'editor', members: [] });
		}
		if (action === 'disable') {
			// Keep the namespace reserved: reassigning it would expose old SQLite records.
			await tx.update(projects).set({ disabledAt: new Date() }).where(eq(projects.id, id));
			await tx.delete(projectMembers).where(members);
			await tx.delete(projectInvitations).where(eq(projectInvitations.projectId, id));
			await tx.execute(sql`select pg_notify('project_access', ${id})`);
			return json({ role: 'local', members: [] });
		}
		if (action === 'enable') {
			await tx.update(projects).set({ disabledAt: null }).where(eq(projects.id, id));
		} else if (project.disabledAt) {
			if (action !== 'status') error(403, 'Cloud sync is disabled.');
			return json({ role: 'local', members: [] });
		}
		if (action === 'remove' && typeof memberId === 'string') {
			await tx.delete(projectMembers).where(and(members, eq(projectMembers.userId, memberId)));
			await tx.execute(sql`select pg_notify('project_access', ${id})`);
		} else if (!['enable', 'status', 'invite'].includes(action)) error(400, 'Invalid action.');
		const invitation = action === 'invite' ? randomBytes(32).toString('base64url') : undefined;
		if (invitation) {
			await tx.insert(projectInvitations).values({
				projectId: id,
				tokenHash: hash(invitation),
				expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000)
			});
		}
		const editors = await tx
			.select({ id: user.id, name: user.name })
			.from(projectMembers)
			.innerJoin(user, eq(user.id, projectMembers.userId))
			.where(members);
		return json({ role: 'owner', members: editors, invitation });
	});
}
