import { page } from '$app/state';
import { untrack } from 'svelte';
import type { UrlHeads } from '@automerge/automerge-repo';
import type {
	RemoteSvgInteraction,
	SvgClaim,
	SvgInteractionEvent,
	SvgAttributeChange
} from '@svg-table/svgeditor';
import { projectPresencePage } from './presence-page';
import { presenceColor } from './project-presence';
import type { ProjectSession } from './project-session';
import type {
	ProjectSvgInteractionChannel,
	ProjectSvgInteractionLease
} from './project-svg-interactions';
import type { RequiredMember } from './required-documents.svelte';

type SvgBinding = Pick<
	RequiredMember<'component-svg', true>,
	'svg' | 'svgRevision' | 'svgHandle' | 'heads' | 'changeSvg' | 'changeSvgAttributes'
>;

/** Shared document commits and ephemeral interaction handoff for SVG editors. */
export function createSvgEditorCollaboration(
	session: () => ProjectSession,
	binding: () => SvgBinding
) {
	let remoteInteractions = $state.raw<RemoteSvgInteraction[]>([]);
	let blockedClaims = $state.raw<SvgClaim[]>([]);
	let channel = $state.raw<ProjectSvgInteractionChannel | null>(null);
	// Read a fresh SVG on mount, side switch, or external revision only.
	const projection = $derived.by(() => {
		const current = binding();
		return { binding: current, revision: current.svgRevision, svg: untrack(() => current.svg) };
	});
	let frozen = $state.raw<typeof projection | null>(null);
	const displayed = $derived(frozen?.binding === binding() ? frozen : projection);
	let activeId: string | null = null;
	let lease: ProjectSvgInteractionLease | null = null;
	let baseHeads: UrlHeads | null = null;
	let commitHeads: Promise<UrlHeads | null> | null = null;

	$effect(() => {
		const handle = binding().svgHandle;
		const project = session();
		if (!handle || project.readOnly) return;
		const pageId = projectPresencePage(page.route.id, page.params).id;
		const current = project.svgInteractions.forDocument(String(handle.documentId), pageId);
		channel = current;
		const unsubscribe = current.subscribe((state) => {
			queueMicrotask(() => {
				if (channel !== current) return;
				remoteInteractions = [...state.handoffs, ...state.active].map((interaction) => ({
					...interaction,
					color: presenceColor(interaction.instanceId)
				}));
				blockedClaims = state.claims;
			});
		});
		const observeHeads = () => current.observeHeads((heads) => handle.hasHeads(heads));
		handle.on('change', observeHeads);
		observeHeads();
		return () => {
			lease?.cancel();
			lease = null;
			activeId = null;
			baseHeads = null;
			commitHeads = null;
			frozen = null;
			if (channel === current) channel = null;
			unsubscribe();
			handle.off('change', observeHeads);
			current.dispose();
			remoteInteractions = [];
			blockedClaims = [];
		};
	});

	return {
		get svg() {
			return displayed.svg;
		},
		get revision() {
			return displayed.revision;
		},
		get remoteInteractions() {
			return remoteInteractions;
		},
		get blockedClaims() {
			return blockedClaims;
		},
		commit(source: string) {
			const current = binding();
			if (!current.svgHandle) return false;
			commitHeads = current.changeSvg(source, baseHeads ?? current.heads);
			return true;
		},
		commitAttributes(changes: readonly SvgAttributeChange[]) {
			const current = binding();
			if (!current.svgHandle) return false;
			commitHeads = current.changeSvgAttributes(changes, baseHeads ?? current.heads);
			return true;
		},
		interaction(event: CustomEvent<SvgInteractionEvent>) {
			const interaction = event.detail;
			const current = binding();
			if (interaction.phase === 'start') {
				commitHeads = null;
				frozen = projection;
				activeId = interaction.interactionId;
				baseHeads = [...current.heads] as UrlHeads;
				lease = null;
				const active = channel;
				if (active) {
					queueMicrotask(() => {
						if (activeId !== interaction.interactionId || channel !== active) return;
						lease = active.begin({
							interactionId: interaction.interactionId,
							kind: interaction.preview.kind,
							nodeIds: interaction.nodeIds,
							claims: interaction.claims,
							baseHeads: current.heads,
							preview: interaction.preview
						});
					});
				}
				return;
			}
			if (interaction.interactionId !== activeId) return;
			if (interaction.phase === 'update') {
				lease?.update(interaction.preview);
				return;
			}
			if (interaction.phase === 'commit') {
				lease?.update(interaction.preview);
				const committing = lease;
				if (committing && commitHeads) {
					void commitHeads.then((heads) =>
						heads ? committing.handoff(heads) : committing.cancel()
					);
				} else committing?.cancel();
			}
			if (interaction.phase === 'cancel') lease?.cancel();
			lease = null;
			activeId = null;
			baseHeads = null;
			commitHeads = null;
			frozen = null;
		}
	};
}
