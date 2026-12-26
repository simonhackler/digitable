import type { FsDir } from '$lib/components/file-browser/adapters/adapter';
import { getContext, setContext, createContext } from 'svelte';
import type { Game } from './types';
import type { LocalPlaytestSession } from '$lib/code-flow/local-playtest.svelte';
import type { ProjectDependencies, RequiredDocuments } from '$lib/collaboration/dependencies';
import type {
	DocumentState,
	GameMetadataDocument,
	OpenProjectSessionOptions,
	ProjectSession,
	ProjectPresenceState,
	ReconciliationStatus
} from '$lib/collaboration';

const key = 'filesystem';

export function setFileSystemContext(fileSystem: { adapter: FsDir | null }) {
	setContext(key, fileSystem);
}

export function getFileSystemContext(): FsDir {
	const context = getContext(key) as { adapter: FsDir | null } | undefined;
	if (!context?.adapter) {
		throw new Error('File system context not set');
	}
	return context.adapter;
}

export const [getGamesContext, setGamesContext] = createContext<{
	readonly existingGames: Game[] | null;
}>();

export type ActiveProject = {
	playtest: LocalPlaytestSession;
	key: string;
	viewKey: string;
	session: ProjectSession;
	metadata: DocumentState<GameMetadataDocument>;
	presence: ProjectPresenceState;
};

export type ActiveProjectState = {
	phase: 'idle' | 'opening' | 'ready' | 'error';
	current: ActiveProject | null;
	reconciliation: ReconciliationStatus;
	background: { state: 'loading' | 'idle' | 'error'; message?: string };
	error: string | null;
};

export const [getActiveProjectState, setActiveProjectState] = createContext<ActiveProjectState>();

export const [getStartProject, setStartProject] =
	createContext<
		(
			name: string,
			options: Pick<OpenProjectSessionOptions, 'joinHistoryUrl' | 'initial'>,
			navigate: () => Promise<void>
		) => Promise<{ error: { message: string } | null }>
	>();

const [routeDocuments, setRouteDocuments] = createContext<() => object>();
export { setRouteDocuments };

export function getRouteDocuments<D extends ProjectDependencies>() {
	return routeDocuments()() as RequiredDocuments<D>;
}

export function getActiveProjectContext(): ActiveProject {
	const state = getActiveProjectState();
	if (state.phase !== 'ready' || !state.current) {
		throw new Error('Active project context is not ready');
	}
	return state.current;
}
