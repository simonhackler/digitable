export type ArtworkSlot = { cardId?: string; side: 'front' | 'back' | 'background' };
export type ArtworkReference = ArtworkSlot & ({ part: string } | { digest: string });
export const slotKey = ({ side, cardId }: ArtworkSlot) => JSON.stringify([side, cardId]);

export const artworkLimits = {
	slots: 4096,
	images: 256,
	pixels: 32_000_000,
	imageBytes: 4 * 1024 ** 2,
	totalBytes: 8 * 1024 ** 2
};

export const messages = {
	sync_pending: 'The checkpoint is still syncing. Retry this revision when connected.',
	reuse_expired: 'Artwork reuse expired. Create a new playtest to refresh the images.',
	artwork_expired: 'The upload expired. Retry to re-upload this revision.',
	invalid_artwork: 'Check the card faces and table background.',
	invalid_source: 'Check game.ts, the table setup and card fields in this checkpoint.',
	invalid_request: 'Could not publish this checkpoint.',
	conflict: 'This submission key was already used for a different checkpoint.',
	forbidden: 'Enable cloud sync in Share project and check your publishing access.',
	timeout: 'Publishing timed out. Check the size of the artwork and the rules setup.',
	limit: 'Publishing exceeded a resource limit. Check the size of the artwork and the rules setup.',
	unavailable: 'Rules publishing is temporarily unavailable.',
	busy: 'The publishing service is busy. Please retry shortly.'
};
export type PublicationErrorCode = keyof typeof messages | 'invalid' | 'crash';
