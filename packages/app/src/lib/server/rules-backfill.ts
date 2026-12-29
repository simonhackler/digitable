import { and, eq, isNotNull } from 'drizzle-orm';
import { db } from '@svg-table/db/client';
import { privateRooms } from '@svg-table/db/schema';
import { tableLayout } from '@svg-table/table/rules';
import western from '../../../../../projects/western-cards/game.ts?raw';
import bindings from '../../../../../projects/western-cards/setup/setup.generated.ts?raw';
import draft from '../../../../game-server/src/rules/draft.mts?raw';
import { loadPlaytestMetadata } from './playtest-storage';
import { backfillPublication } from './rules-consumer';
import type { Input } from './rules-store';

// Operator-only startup task. These are build inputs, never imported games.
// The original setup and bindings stay paired even if project history changed.
export async function backfill(mode: string) {
	if (mode !== 'apply' && mode !== 'rehearse') throw new Error('Invalid rules backfill mode');
	const pending = await db
		.select({ id: privateRooms.id })
		.from(privateRooms)
		.where(and(isNotNull(privateRooms.inviteCode), isNotNull(privateRooms.rules)));
	for (const { id } of pending) {
		const [room] = await db.select().from(privateRooms).where(eq(privateRooms.id, id));
		if (!room?.rules || !room.inviteCode) throw new Error('Legacy room changed');
		const metadata = await loadPlaytestMetadata(room.inviteCode);
		const layout = metadata?.rulesLayout;
		if (!metadata || !layout || metadata.privateRoomId !== id)
			throw new Error('Missing legacy layout');
		const { gameId, table, art } = room.rules;
		if (gameId !== 'western-cards' && gameId !== 'western-draft')
			throw new Error('Unknown legacy game');
		const source =
			gameId === 'western-cards'
				? western
				: draft.replace('@digitable/western-cards/setup', './setup/setup.generated');
		const entries: Input['entries'] = [];
		const artwork: Uint8Array[] = [];
		function add(url: string, entry: Input['entries'][number]) {
			const match = /^data:image\/webp;base64,([A-Za-z0-9+/]+={0,2})$/.exec(url);
			if (!match) throw new Error('Invalid legacy image');
			const bytes = Buffer.from(match[1], 'base64');
			if (bytes.toString('base64') !== match[1]) throw new Error('Invalid legacy encoding');
			entries.push(entry);
			artwork.push(bytes);
		}
		for (const [cardId, card] of Object.entries(art)) {
			for (const side of ['front', 'back'] as const) {
				add(card[side], {
					cardId,
					side,
					width: 250,
					height: Math.min(500, Math.round((250 * card.height) / card.width)),
					cardWidth: card.width,
					cardHeight: card.height
				});
			}
		}
		if (layout.customTableSvg) {
			const { width, height } = layout.table.table;
			const scale = Math.min(2, 2048 / Math.max(width, height));
			const match = / href="([^"]+)"/.exec(layout.customTableSvg);
			if (!match) throw new Error('Invalid legacy background');
			add(match[1], {
				side: 'background',
				width: Math.max(1, Math.round(width * scale)),
				height: Math.max(1, Math.round(height * scale))
			});
		}
		await backfillPublication(
			id,
			metadata.projectName,
			{
				table,
				layout: tableLayout(layout.table, null),
				entries,
				source,
				bindings,
				minPlayers: 2,
				maxPlayers: 2
			},
			artwork,
			mode === 'apply'
		);
	}
}
