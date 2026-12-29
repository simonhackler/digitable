export async function withProjectLock<T>(name: string, operation: () => Promise<T>): Promise<T> {
	if (!navigator.locks) throw new Error('Project storage requires Web Locks in a secure context.');
	return await navigator.locks.request(
		`digitable-automerge:${name}`,
		{ mode: 'exclusive' },
		operation
	);
}
