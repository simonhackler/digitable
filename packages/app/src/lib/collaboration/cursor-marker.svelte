<script lang="ts">
	let { name, color }: { name: string; color: string } = $props();
</script>

<svg viewBox="4 2.8 24 24" class="h-5 w-5 overflow-visible drop-shadow-sm" aria-hidden="true">
	<path
		d="M4 2.8v16.4l4.4-4.4 3.1 6.2 3-1.5-3.1-6.1h6.2L4 2.8Z"
		fill={color}
		stroke="white"
		stroke-width="1.5"
		stroke-linejoin="round"
	/>
</svg>
<span
	class="ml-3 block max-w-40 truncate rounded-r-md rounded-bl-md px-2 py-1 text-xs font-medium whitespace-nowrap text-white shadow-sm"
	style:background-color={color}
>
	{name}
</span>
