<script lang="ts">
	import * as Dialog from '$lib/components/ui/dialog/index.js';
	import * as Form from '$lib/components/ui/form/index.js';
	import { Button } from '$lib/components/ui/button/index.js';
	import { Input } from '$lib/components/ui/input/index.js';
	import { superForm, defaults } from 'sveltekit-superforms';
	import { fromAction } from 'svelte/attachments';
	import { zod4 } from 'sveltekit-superforms/adapters';
	import z from 'zod';
	import type { PlayMode } from '$lib/playtests/rules-publication';

	interface Props {
		title: string;
		actionName: string;
		creatingName: string;
		publication?: boolean;
		disabled?: boolean;
		rules?: { message: string; ready: boolean };
		onCheckRules?: () => void;
		onSubmit: (name: string, password: string | undefined, mode: PlayMode) => void;
	}
	const {
		onSubmit: createRoom,
		title,
		actionName,
		creatingName,
		publication = false,
		disabled = false,
		onCheckRules,
		rules
	}: Props = $props();
	let mode = $state<PlayMode>('freeform');
	let creating = $state(false);
	const blocked = $derived(
		disabled || creating || (mode === 'rules' && (!publication || !rules?.ready))
	);
	const createRoomSchema = z.object({
		name: z.string().min(3).max(40),
		password: z.string().max(32).optional()
	});
	const form = superForm(defaults(zod4(createRoomSchema)), {
		SPA: true,
		validators: zod4(createRoomSchema),
		onUpdate({ form }) {
			if (form.valid && !blocked) {
				creating = true;
				createRoom($formData.name, $formData.password, mode);
				$formData.password = '';
				mode = 'freeform';
				creating = false;
				open = false;
			}
		}
	});
	const { form: formData, enhance } = form;
	let open = $state(false);
</script>

<Dialog.Root
	bind:open
	onOpenChange={(value) => {
		if (!value) {
			mode = 'freeform';
			$formData.password = '';
		}
	}}
>
	<Dialog.Trigger>
		{#snippet child({ props })}
			<Button {...props} class="self-start" disabled={creating || disabled}>
				{creating ? creatingName : actionName}
			</Button>
		{/snippet}
	</Dialog.Trigger>
	<Dialog.Content>
		<Dialog.Header>
			<Dialog.Title>{title}</Dialog.Title>
			<Dialog.Description></Dialog.Description>
		</Dialog.Header>
		<form class="flex flex-col gap-4" {@attach fromAction(enhance)}>
			<Form.Field {form} name="name">
				<Form.Control>
					{#snippet children({ props })}
						<Form.Label>Name</Form.Label>
						<Input {...props} bind:value={$formData.name} />
					{/snippet}
				</Form.Control>
				<Form.FieldErrors />
			</Form.Field>
			<Form.Field {form} name="password">
				<Form.Control>
					{#snippet children({ props })}
						<Form.Label>Password</Form.Label>
						<Input
							{...props}
							type="password"
							autocomplete="new-password"
							bind:value={$formData.password}
						/>
					{/snippet}
				</Form.Control>
				<Form.FieldErrors />
			</Form.Field>
			{#if publication}
				<label class="grid gap-2 text-sm font-medium">
					Play mode
					<select
						class="border-input bg-background h-9 rounded-md border px-3"
						bind:value={mode}
						onchange={(event) => {
							if (event.currentTarget.value === 'rules') onCheckRules?.();
						}}
					>
						<option value="freeform">Freeform</option>
						<option value="rules">Rules-based</option>
					</select>
				</label>
				{#if mode === 'rules'}
					<p class="text-muted-foreground text-sm" aria-live="polite">
						{rules?.message ?? 'Checking rules…'}
					</p>
					<p class="text-muted-foreground text-sm">
						Publish the working revision. Enable cloud sync in Share project and keep this tab open
						until the build is queued.
					</p>
				{/if}
			{/if}
			<Dialog.Footer>
				<Dialog.Close>
					{#snippet child({ props })}
						<Button {...props} variant="outline" disabled={creating}>Cancel</Button>
					{/snippet}
				</Dialog.Close>
				<Button type="submit" disabled={blocked}>
					{creating ? creatingName : actionName}
				</Button>
			</Dialog.Footer>
		</form>
	</Dialog.Content>
</Dialog.Root>
