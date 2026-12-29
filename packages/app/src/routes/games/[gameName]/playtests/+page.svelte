<script lang="ts">
	import { browser } from '$app/environment';
	import { resolve } from '$app/paths';
	import { Button } from '$lib/components/ui/button';
	import * as Card from '$lib/components/ui/card/index.js';
	import { Input } from '$lib/components/ui/input';
	import {
		importRegisteredPlaytestFeedback,
		registerPlaytestFeedbackImport,
		type RemotePlaytestFeedback
	} from '$lib/playtests/feedback';
	import { exportProjectSnapshotForPlaytest } from '$lib/playtests/project-transfer';
	import type { PlayMode } from '$lib/playtests/rules-publication';
	import { rulesPublisher, type Progress } from '$lib/playtests/submit-rules';
	import { sameHeads } from '$lib/collaboration';
	import type { PageProps } from './$types';
	import { requireParam } from '$lib/utils/assert';
	import { Clipboard, ExternalLink } from '@lucide/svelte';
	import { onMount } from 'svelte';
	import { Err, tryAsync } from 'wellcrafted/result';
	import { getActiveProjectContext, getRouteDocuments } from '../../context';
	import CreateRoomModal from '../../../playtests/[playtestId]/create-room-modal.svelte';

	const { data }: PageProps = $props();
	const project = getActiveProjectContext();
	const documents = getRouteDocuments<import('./$types').PageData['projectNeeds']>();
	const projectName = $derived(requireParam('gameName'));
	const dateFormatter = new Intl.DateTimeFormat(undefined, {
		dateStyle: 'medium',
		timeStyle: 'short'
	});

	const playtests = $derived(documents.registry.document?.playtests ?? []);
	let feedbackByPlaytest = $state<Record<string, RemotePlaytestFeedback[]>>({});
	let feedbackErrors = $state<Record<string, string>>({});
	let loadingFeedback = $state<Record<string, boolean>>({});
	let isStartingPlaytest = $state(false);
	let isImportingFeedback = $state(false);
	let statusMessage = $state<string | null>(null);
	let errorMessage = $state<string | null>(null);
	let origin = $state('');
	let publisher: ReturnType<typeof rulesPublisher> | undefined;
	let pending = $state<ReturnType<ReturnType<typeof rulesPublisher>['current']>>();
	let stage = $state<Progress>();
	let retryPassword = $state('');
	let readiness = $state<{ ready: boolean; message: string }>();

	const sortedPlaytests = $derived(
		[...playtests].sort((a, b) => b.createdAt.localeCompare(a.createdAt))
	);

	function messageFrom(error: unknown, fallback: string): string {
		if (error && typeof error === 'object' && 'message' in error) {
			const message = error.message;
			if (typeof message === 'string' && message.length > 0) return message;
		}

		return fallback;
	}

	function buildInviteUrl(playtestId: string): string {
		const path = resolve('/playtests/[playtestId]', { playtestId });
		if (!origin) return path;
		return new URL(path, origin).toString();
	}

	function formatDate(value: string): string {
		const date = new Date(value);
		if (Number.isNaN(date.getTime())) return value;
		return dateFormatter.format(date);
	}

	function visibleMarkdown(markdown: string): string {
		const withoutFrontmatter = markdown.replace(/^---\n[\s\S]*?\n---\n\n?/, '');
		return withoutFrontmatter.trim();
	}

	async function fetchPlaytestFeedback(playtestId: string): Promise<RemotePlaytestFeedback[]> {
		const response = await fetch(resolve('/api/playtests/[playtestId]/feedback', { playtestId }));
		if (response.status === 403 || response.status === 404) {
			return [];
		}

		if (!response.ok) {
			throw new Error(await response.text());
		}

		const body = (await response.json()) as { feedback: RemotePlaytestFeedback[] };
		return body.feedback;
	}

	async function loadFeedbackFor(playtestId: string) {
		loadingFeedback = { ...loadingFeedback, [playtestId]: true };
		feedbackErrors = { ...feedbackErrors, [playtestId]: '' };

		const loaded = await tryAsync({
			try: () => fetchPlaytestFeedback(playtestId),
			catch: (cause) => Err(cause instanceof Error ? cause : new Error(String(cause)))
		});

		loadingFeedback = { ...loadingFeedback, [playtestId]: false };
		if (loaded.error) {
			feedbackErrors = {
				...feedbackErrors,
				[playtestId]: messageFrom(loaded.error, 'Could not load feedback')
			};
			return;
		}

		feedbackByPlaytest = { ...feedbackByPlaytest, [playtestId]: loaded.data };
	}

	async function loadPlaytests() {
		errorMessage = null;
		await Promise.all(playtests.map((playtest) => loadFeedbackFor(playtest.playtestId)));
		await importFeedback();
	}

	async function checkRules() {
		readiness = undefined;
		try {
			const { rulesReadiness } = await import('$lib/playtests/rules-publication');
			const captured = await project.session.snapshot();
			if (captured.error) throw new Error(captured.error.message);
			const snapshot = captured.data;
			const { minPlayers, maxPlayers } = rulesReadiness(snapshot);
			const range = minPlayers === maxPlayers ? minPlayers : `${minPlayers}–${maxPlayers}`;
			const id = sortedPlaytests.find((playtest) => playtest.checkpointId)?.checkpointId;
			const previous = id && project.session.getHistory().checkpoints[id];
			const kinds = [
				'game-metadata',
				'code-flow',
				'component-data',
				'component-svg',
				'table-setup',
				'asset'
			] as const;
			const members = kinds.flatMap((kind) => snapshot.members(kind));
			const changed =
				previous &&
				(members.length !==
					Object.values(previous.members).filter((member) =>
						kinds.some((kind) => kind === member.kind)
					).length ||
					members.some((member) => {
						const last = previous.members[member.id];
						return !last || last.path !== member.path || !sameHeads(last.heads, member.heads);
					}));
			const comparison = previous
				? changed
					? 'Changes since the last publication.'
					: 'Matches the last publication.'
				: '';
			const local = project.playtest.changed(snapshot)
				? 'Local play is running an older revision.'
				: '';
			readiness = {
				ready: true,
				message: `Rules ready · ${range} players. ${comparison} ${local}`
			};
		} catch (error) {
			readiness = { ready: false, message: messageFrom(error, 'Could not check the rules.') };
		}
	}

	async function publish(name?: string, password?: string) {
		if (!publisher || isStartingPlaytest) return;
		isStartingPlaytest = true;
		statusMessage = null;
		errorMessage = null;
		retryPassword = '';
		try {
			await publisher.run(
				(value) => {
					stage = value;
					pending = publisher?.current();
				},
				name,
				password
			);
			await loadPlaytests();
		} catch (error) {
			stage = undefined;
			errorMessage = !navigator.onLine
				? 'You are offline. Reconnect to continue publishing.'
				: messageFrom(error, 'Could not publish the rules.');
		} finally {
			pending = publisher?.current();
			isStartingPlaytest = false;
		}
	}

	async function startPlaytest(
		_name: string,
		playtestPassword: string | undefined,
		mode: PlayMode
	) {
		if (isStartingPlaytest) return;
		const password = playtestPassword?.trim();
		const name = _name.trim();
		if (mode === 'rules') return publish(name, password);

		isStartingPlaytest = true;
		stage = undefined;
		statusMessage = null;
		errorMessage = null;

		const created = await tryAsync({
			try: async () => {
				const captured = await project.session.snapshot();
				if (captured.error) throw new Error(captured.error.message);
				const files = await exportProjectSnapshotForPlaytest(captured.data);
				// TODO: This shouldn't be an untyped api call.
				const response = await fetch(resolve('/api/playtests'), {
					method: 'POST',
					headers: {
						'content-type': 'application/json'
					},
					body: JSON.stringify({
						projectName,
						name,
						mode,
						files,
						password: password || undefined
					})
				});

				if (!response.ok) {
					const failure = response.headers.get('content-type')?.includes('application/json')
						? await response.json()
						: null;
					throw new Error(messageFrom(failure, `Could not publish playtest (${response.status}).`));
				}

				const result = (await response.json()) as { playtestId: string };
				const registered = await registerPlaytestFeedbackImport(
					project.session,
					result.playtestId,
					name
				);
				if (registered.error) {
					throw new Error(registered.error.message);
				}
				return result.playtestId;
			},
			catch: (cause) => Err(cause instanceof Error ? cause : new Error(String(cause)))
		});

		isStartingPlaytest = false;
		if (created.error) {
			errorMessage = messageFrom(created.error, 'Could not start playtest');
			return;
		}

		statusMessage = 'Playtest started';
		playtestPassword = '';
		await loadPlaytests();
	}

	async function importFeedback() {
		if (isImportingFeedback || project.session.readOnly) return;

		isImportingFeedback = true;
		errorMessage = null;
		const imported = await importRegisteredPlaytestFeedback({
			session: project.session,
			fetchFeedback: fetchPlaytestFeedback
		});

		if (imported.error) {
			isImportingFeedback = false;
			errorMessage = messageFrom(imported.error, 'Could not import playtest feedback');
			return;
		}
		isImportingFeedback = false;

		if (imported.data > 0) {
			statusMessage = `Imported ${imported.data} feedback ${imported.data === 1 ? 'note' : 'notes'}`;
		}
	}

	onMount(() => {
		if (browser) origin = window.location.href;
		if (data.rulesEnabled && !project.session.readOnly && data.user) {
			publisher = rulesPublisher(project.session, data.user.id);
			const active = publisher;
			void active
				.resume()
				.then((job) => {
					if (publisher !== active) return;
					pending = job;
					if (job?.accepted) void publish();
				})
				.catch(() => {
					errorMessage = 'Could not restore a pending publication.';
				});
		}
		void loadPlaytests();
		return () => {
			publisher?.stop();
			publisher = undefined;
		};
	});
</script>

<div class="mx-auto flex max-w-5xl flex-col gap-6 p-6">
	<div class="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
		<div>
			<h1 class="text-2xl font-semibold">Playtests</h1>
			<p class="text-muted-foreground text-sm">{projectName}</p>
		</div>
		<div class="flex flex-wrap gap-2">
			<CreateRoomModal
				publication={data.rulesEnabled && !!data.user}
				disabled={isStartingPlaytest || !!pending || project.session.readOnly}
				rules={readiness}
				onCheckRules={checkRules}
				onSubmit={startPlaytest}
				title="Create Playtest"
				actionName="Create Playtest"
				creatingName="Creating..."
			/>
		</div>
	</div>

	{#if stage}
		<p class="text-sm" role="status">
			{stage}
			{#if pending?.accepted}
				· You can close this tab and check back later.
			{:else if stage !== 'Ready'}
				· Keep this tab open until the build is queued.
			{/if}
		</p>
	{/if}
	{#if statusMessage}
		<p class="text-muted-foreground text-sm" aria-live="polite">{statusMessage}</p>
	{/if}
	{#if errorMessage}
		<p class="text-destructive text-sm" aria-live="polite">{errorMessage}</p>
	{/if}
	{#if pending && !isStartingPlaytest}
		<div class="flex flex-wrap items-center gap-3 text-sm">
			<span>Checkpoint {pending.checkpointId.slice(-8)}</span>
			{#if pending.needsPassword}
				<Input
					class="max-w-xs"
					type="password"
					aria-label="Playtest password"
					placeholder="Re-enter playtest password"
					bind:value={retryPassword}
				/>
			{/if}
			<Button
				size="sm"
				disabled={pending.needsPassword && !retryPassword.trim()}
				onclick={() => publish(undefined, retryPassword.trim())}
			>
				{pending.accepted ? 'Check status' : 'Retry this revision'}
			</Button>
			<Button
				size="sm"
				variant="outline"
				onclick={async () => {
					await publisher?.discard();
					pending = undefined;
					errorMessage = null;
					retryPassword = '';
				}}>{pending.accepted ? 'Dismiss' : 'Discard retry'}</Button
			>
		</div>
	{/if}

	{#if sortedPlaytests.length === 0}
		<Card.Root>
			<Card.Content class="text-muted-foreground py-10 text-center text-sm">
				No playtests have been started for this game.
			</Card.Content>
		</Card.Root>
	{:else}
		<div class="grid gap-4">
			{#each sortedPlaytests as playtest (playtest.playtestId)}
				{@const feedback = feedbackByPlaytest[playtest.playtestId] ?? []}
				<Card.Root>
					<Card.Header class="gap-3">
						<div class="flex flex-col gap-3 md:flex-row md:items-start md:justify-between">
							<div>
								<Card.Title class="text-lg">
									Playtest {playtest.playtestId.slice(0, 8)}
									{playtest.name}
								</Card.Title>
								<p class="text-muted-foreground text-sm">
									Started {formatDate(playtest.createdAt)}
									{#if playtest.checkpointId}
										· <a
											class="underline"
											href={resolve(
												`/games/[gameName]/code-flow?checkpoint=${encodeURIComponent(playtest.checkpointId)}`,
												{ gameName: projectName }
											)}
										>
											View checkpoint {playtest.checkpointId.slice(-8)}
										</a>
									{/if}
								</p>
							</div>
							<div class="flex gap-2">
								<Button
									variant="outline"
									size="sm"
									onclick={() => navigator.clipboard.writeText(buildInviteUrl(playtest.playtestId))}
								>
									<Clipboard class="mr-2 h-4 w-4" />
									Copy
								</Button>
								<Button variant="outline" size="sm" href={`/playtests/${playtest.playtestId}`}>
									<ExternalLink class="mr-2 h-4 w-4" />
									Open
								</Button>
							</div>
						</div>
						<Input
							readonly
							value={buildInviteUrl(playtest.playtestId)}
							aria-label="Playtest invite link"
						/>
					</Card.Header>
					<Card.Content class="space-y-4">
						<div class="flex items-center justify-between gap-3">
							<h2 class="text-base font-medium">Feedback</h2>
							<p class="text-muted-foreground text-sm">
								{feedback.length}
								{feedback.length === 1 ? 'note' : 'notes'}
							</p>
						</div>

						{#if loadingFeedback[playtest.playtestId]}
							<p class="text-muted-foreground text-sm">Loading feedback...</p>
						{:else if feedbackErrors[playtest.playtestId]}
							<p class="text-destructive text-sm">{feedbackErrors[playtest.playtestId]}</p>
						{:else if feedback.length === 0}
							<p class="text-muted-foreground text-sm">No feedback submitted yet.</p>
						{:else}
							<div class="space-y-3">
								{#each feedback as note (note.id)}
									<article class="border-border rounded-md border p-4">
										<div
											class="mb-3 flex flex-col gap-1 md:flex-row md:items-start md:justify-between"
										>
											<div>
												<h3 class="font-medium">{note.title}</h3>
												<p class="text-muted-foreground text-sm">
													{note.authorName || 'Player'}
												</p>
											</div>
											<time class="text-muted-foreground text-sm" datetime={note.submittedAt}>
												{formatDate(note.submittedAt)}
											</time>
										</div>
										<pre
											class="bg-muted rounded-md p-3 text-sm whitespace-pre-wrap">{visibleMarkdown(
												note.markdown
											)}</pre>
									</article>
								{/each}
							</div>
						{/if}
					</Card.Content>
				</Card.Root>
			{/each}
		</div>
	{/if}
</div>
