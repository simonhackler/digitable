export function isProjectId(value: unknown): value is string {
	return typeof value === 'string' && /^[a-f0-9]{32}$/.test(value);
}

export function isCheckpointId(value: unknown): value is string {
	return (
		typeof value === 'string' &&
		/^(?:checkpoint-[a-f0-9]{64}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/.test(value)
	);
}

export function isPublicationDigest(value: unknown): value is string {
	return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}
