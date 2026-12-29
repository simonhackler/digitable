import { z } from 'zod';
import { Err, trySync } from 'wellcrafted/result';

export const gameMetadataSchema = z
	.object({
		name: z.string().min(1).max(80),
		minPlayers: z.number().int().min(1).max(20),
		maxPlayers: z.number().int().min(1).max(20),
		description: z.string().max(500),
		tags: z.array(z.string()).optional().default([]),
		digitableVersion: z.string().optional()
	})
	.refine((metadata) => metadata.minPlayers <= metadata.maxPlayers, {
		message: 'minPlayers must be less than or equal to maxPlayers',
		path: ['maxPlayers']
	});

export const feedbackRegistrySchema = z.object({
	version: z.literal(1),
	playtests: z.array(
		z.object({
			name: z.string(),
			playtestId: z.string(),
			checkpointId: z.string().max(128).optional(),
			createdAt: z.string(),
			importedFeedbackIds: z.array(z.string())
		})
	)
});

export type GameMetadata = z.infer<typeof gameMetadataSchema>;
export type FeedbackRegistry = z.infer<typeof feedbackRegistrySchema>;

export function parseFeedbackRegistry(source: string): FeedbackRegistry {
	const decoded = trySync({
		try: () => JSON.parse(source) as unknown,
		catch: (cause) => Err(new Error('feedback/playtests.json is not valid JSON.', { cause }))
	});
	if (decoded.error) throw decoded.error;
	const parsed = feedbackRegistrySchema.safeParse(decoded.data);
	if (!parsed.success)
		throw new Error(
			`feedback/playtests.json has an unsupported format: ${parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ')}`
		);
	return parsed.data;
}
