import type { AutomergeUrl } from '@automerge/automerge-repo';

export type ProjectAccess = {
	role: 'local' | 'owner' | 'editor';
	members: { id: string; name: string }[];
	invitation?: string;
};

export function parseProjectInvitation(value: string) {
	return /#([\w-]{43})$/.exec(value.trim())?.[1];
}

export function projectAccess(input: {
	action: 'accept';
	token: string;
}): Promise<{ historyUrl: AutomergeUrl }>;
export function projectAccess(input: {
	action: 'status' | 'enable' | 'disable' | 'invite' | 'remove';
	historyUrl: AutomergeUrl;
	memberId?: string;
	claim?: string;
}): Promise<ProjectAccess>;
export async function projectAccess(input: object) {
	const response = await fetch('/app/api/project-access', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(input)
	});
	if (!response.ok)
		throw new Error((await response.json()).message ?? 'Could not update project access.');
	return response.json();
}
