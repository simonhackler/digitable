import { randomUUID } from 'node:crypto';
import { games } from '@svg-table/table/games';
import { Err, trySync } from 'wellcrafted/result';
import { publishRules, rulesPublication } from '$lib/playtests/rules-publication';
import { playtestPlayerLimitsFromFiles } from '$lib/server/playtest-player-limits';
import { error, json, type RequestHandler } from '@sveltejs/kit';
import { createPrivateRoom } from '@svg-table/db/private-rooms';
import {
	formatByteLimit,
	getPlaytestProjectMaxBytes,
	getPlaytestProjectSize
} from '$lib/server/playtest-project-size';
import { savePlaytestProject, type IncomingPlaytestFile } from '$lib/server/playtest-storage';

type CreatePlaytestBody = {
	projectName?: unknown;
	files?: unknown;
	password?: unknown;
	mode?: unknown;
	rules?: unknown;
};

function publication(
	body: CreatePlaytestBody,
	files: IncomingPlaytestFile[]
): Partial<ReturnType<typeof publishRules>> {
	if (body.mode === undefined || body.mode === 'freeform') {
		if (body.rules !== undefined) error(400, 'Unexpected rules setup');
		return {};
	}
	if (body.mode !== 'rules') error(400, 'Invalid play mode');
	const setup = rulesPublication.safeParse(body.rules);
	if (!setup.success) error(400, 'Invalid rules setup. Check the table and WebP artwork.');
	if (files.length !== 1 || files[0].path !== 'game.json') error(400, 'Expected only game.json');
	const limits = playtestPlayerLimitsFromFiles(files);
	if (limits.error) error(400, limits.error.message);
	const game = games[setup.data.gameId];
	if (limits.data.minPlayers > game.minPlayers || limits.data.maxPlayers < game.maxPlayers)
		error(400, `The project's player limits must support ${game.label}.`);
	const result = trySync({
		try: () => publishRules(setup.data),
		catch: (cause) => Err(cause instanceof Error ? cause : new Error('Invalid rules setup'))
	});
	if (result.error) error(400, result.error.message);
	return result.data;
}

function validateFile(file: unknown): IncomingPlaytestFile {
	if (!file || typeof file !== 'object') {
		error(400, 'Invalid file entry');
	}

	const input = file as Record<string, unknown>;
	if (
		typeof input.path !== 'string' ||
		typeof input.contentBase64 !== 'string' ||
		typeof input.contentType !== 'string' ||
		typeof input.size !== 'number' ||
		!Number.isSafeInteger(input.size) ||
		input.size < 0
	) {
		error(400, 'Invalid file entry');
	}

	return {
		path: input.path,
		contentBase64: input.contentBase64,
		contentType: input.contentType,
		size: input.size
	};
}

export const POST: RequestHandler = async ({ locals, request }) => {
	if (!locals.user) {
		error(401, 'Not authenticated');
	}

	const body = (await request.json()) as CreatePlaytestBody;
	if (typeof body.projectName !== 'string' || body.projectName.length === 0) {
		error(400, 'Missing projectName');
	}

	if (!Array.isArray(body.files) || body.files.length === 0) {
		error(400, 'Missing project files');
	}
	if (body.password !== undefined && typeof body.password !== 'string') {
		error(400, 'Invalid password');
	}

	const playtestId = randomUUID();
	const files = body.files.map(validateFile);
	const maxProjectBytes = getPlaytestProjectMaxBytes();
	if (getPlaytestProjectSize(files) >= maxProjectBytes) {
		error(413, `Playtest project must be smaller than ${formatByteLimit(maxProjectBytes)}`);
	}
	const { rules, rulesLayout } = publication(body, files);

	const room = await createPrivateRoom({
		ownerUserId: locals.user.id,
		inviteCode: playtestId,
		rules,
		password: body.password
	});

	await savePlaytestProject({
		metadata: {
			version: 1,
			id: playtestId,
			projectName: body.projectName,
			privateRoomId: room.id,
			rulesLayout,
			createdByUserId: locals.user.id,
			createdAt: new Date().toISOString(),
			files: files.map(({ path, contentType, size }) => ({ path, contentType, size }))
		},
		files
	});

	return json({
		playtestId,
		projectName: body.projectName,
		privateRoomId: room.id,
		invitePath: `/playtests/${playtestId}`
	});
};
