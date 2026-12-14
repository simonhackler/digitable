<script lang="ts">
	import { onNavigate } from '$app/navigation';
	import { Button } from '$lib/components/ui/button';
	import * as ContextMenu from '$lib/components/ui/context-menu/index.js';
	import { useDebounce } from 'runed';
	import Papa from 'papaparse';
	import jspreadsheet, { type JspreadsheetInstanceElement } from 'jspreadsheet-ce';
	import type { Attachment } from 'svelte/attachments';
	import { getActiveProjectContext } from '../../../../context';
	import {
		generateSvg,
		queuePreviews,
		updateSvg,
		createHighlightRect,
		appendHighlightToSvg
	} from '../../../svg-helpers';
	import { defaultContextMenuItems, type SheetContextMenuItem } from './default-contextmenu';
	import Toolbar from './toolbar.svelte';
	import { type CellValue } from 'jspreadsheet-ce';
	import {
		loadSvgsAndDataForSidesFromDocument,
		resolveSessionImageReference
	} from '../../../data-loader';
	import { assert, requireParam } from '$lib/utils/assert';
	import PlusIcon from '@lucide/svelte/icons/plus';
	import { ImageEditor } from './custom-image';
	import { getDeckSideIndexContext } from '../svg-context.svelte';
	import { createPresenceRegionAttachment } from '$lib/collaboration/presence-surfaces';
	import type { RequiredMember } from '$lib/collaboration/required-documents.svelte';

	const {
		svgTemplateFront,
		svgTemplateBack,
		dataMember
	}: {
		svgTemplateFront: SVGSVGElement;
		svgTemplateBack: SVGSVGElement;
		dataMember: RequiredMember<'component-data', true>;
	} = $props();

	type SvgSide = {
		template: SVGSVGElement;
		columnPrefix: string;
	};
	type SvgCard = { sides: SVGSVGElement[]; images: Map<string, string> };

	let scrollEl: HTMLElement;

	const projectName = $derived(requireParam('gameName'));
	const cardName = $derived(requireParam('deckName'));
	const project = getActiveProjectContext();
	const deckSideIndex = getDeckSideIndexContext();
	const sides: SvgSide[] = $derived([
		{ template: svgTemplateFront, columnPrefix: '' },
		{ template: svgTemplateBack, columnPrefix: 'back_' }
	]);

	const loadedSvgsAndData = $derived(
		loadSvgsAndDataForSidesFromDocument(cardName, sides, dataMember.document ?? undefined, {
			missingDataCsv: 'generate'
		})
	);
	const loadedData = $derived.by(() => {
		if (loadedSvgsAndData.error) throw new Error(loadedSvgsAndData.error.message);
		return loadedSvgsAndData.data;
	});
	const { svgData, spreadsheetData, imagePaths } = $derived(loadedData);

	const spreadsheetHeaders = $derived(spreadsheetData.cols.map((c) => c.title as string));

	// TODO: I want this to be derived but there is something i don't understand about derived, reactivity and the object references
	let cards: SvgCard[] = $derived(spreadsheetData.data.map((row) => generateCard(row)));

	// Ideally this would be set directly from a reactive value from the spreadsheet
	let deletedSvgColumns = $derived(
		Array.from(svgData.values())
			.filter((col) => !spreadsheetData.cols.some((c) => c.title === col.title))
			.map((c) => c.title as string)
	);

	const activeSideIndex = $derived(
		Math.min(deckSideIndex.sideIndex, Math.max(0, sides.length - 1))
	);
	const activeSide = $derived(sides[activeSideIndex] ?? sides[0]);
	const showFront = $derived(activeSideIndex === 0);
	const svgsToShow = $derived(cards.map((card) => card.sides[activeSideIndex] ?? card.sides[0]));

	let spreadsheet: jspreadsheet.WorksheetInstance[] = $state([]);
	const spreadsheetPresence = createPresenceRegionAttachment({
		id: 'spreadsheet',
		space: 'scroll'
	});
	const cardPreviewPresence = createPresenceRegionAttachment({
		id: 'card-previews',
		space: 'visible'
	});
	let selectionRects: SVGRectElement[] = [];
	let saveStatus = $state<'saved' | 'saving' | 'error'>('saved');
	let activeSavePromises = $state<Promise<void>[]>([]);
	let savedGeneratedCsv = false;

	function flip() {
		deckSideIndex.flipSideIndex(sides.length);
	}

	function sideOptions(side: SvgSide) {
		return side.columnPrefix ? { columnPrefix: side.columnPrefix } : {};
	}

	function generateCard(row: string[]): SvgCard {
		return {
			images: new Map(
				spreadsheetData.cols.flatMap((column, i) =>
					column.type === ImageEditor ? [[spreadsheetHeaders[i], row[i] ?? ''] as const] : []
				)
			),
			sides: sides.map((side) =>
				generateSvg(side.template, spreadsheetHeaders, row, imagePaths, sideOptions(side))
			)
		};
	}

	// Preview resources never gate mounting the worksheet. Keep the SVG nodes
	// stable and discard late results from an earlier edit or asset replacement.
	function mountPreviews(element: HTMLElement) {
		scrollEl = element;
		const previews = cards;
		const paths = imagePaths;
		const name = projectName;
		const side = activeSideIndex;
		let generation = 0;
		let cancel: (() => void) | undefined;
		const unsubscribe = project.session.subscribeInventory(() => {
			cancel?.();
			const current = ++generation;
			cancel = queuePreviews(
				element,
				previews,
				(card) => card.sides[side],
				(card) => {
					for (const [column, value] of card.images) {
						void resolveSessionImageReference(project.session, name, value).then((url) => {
							if (generation !== current || card.images.get(column) !== value) return;
							paths.set(value, url);
							updateCardSvgColumn(card, column, value);
						});
					}
				}
			);
		});
		return () => {
			generation++;
			cancel?.();
			unsubscribe();
		};
	}

	function columnBelongsToSide(side: SvgSide, col: string) {
		if (side.columnPrefix) return col.startsWith(side.columnPrefix);
		return !sides.some((other) => other.columnPrefix && col.startsWith(other.columnPrefix));
	}

	function elementIdForSideColumn(side: SvgSide, col: string) {
		if (!columnBelongsToSide(side, col)) return '';
		return side.columnPrefix ? col.slice(side.columnPrefix.length) : col;
	}

	function updateCardSvgColumn(card: SvgCard, col: string, value: string) {
		sides.forEach((side, index) => {
			const elementId = elementIdForSideColumn(side, col);
			if (elementId) updateSvg(card.sides[index], elementId, value, imagePaths);
		});
	}

	function findVisibleHeaderIndex(elementId: string, headers: string[]) {
		if (!activeSide.columnPrefix) return headers.findIndex((header) => header === elementId);
		const sideIndex = headers.findIndex(
			(header) => header === `${activeSide.columnPrefix}${elementId}`
		);
		return sideIndex >= 0 ? sideIndex : headers.findIndex((header) => header === elementId);
	}

	function getVisibleSvgElementId(col: string) {
		return elementIdForSideColumn(activeSide, col);
	}

	async function saveCsv(): Promise<void> {
		const rows = spreadsheet[0]?.getData() ?? [];
		if (!rows.length) return;
		const header = spreadsheet[0].getHeaders(true) as string[];

		const csvText = Papa.unparse([header, ...rows], { newline: '\n' });
		const res = await project.session.put({
			path: `components/${cardName}/data.csv`,
			data: csvText
		});
		if (res.error) throw new Error(`Upload failed for data.csv: ${res.error.message}`);
	}

	function saveCsvAndTrack() {
		saveStatus = 'saving';
		const promise = saveCsv();
		activeSavePromises = [...activeSavePromises, promise];
		void promise
			.then(() => {
				saveStatus = 'saved';
			})
			.catch((error) => {
				saveStatus = 'error';
				console.error('Failed to save data.csv', error);
			})
			.finally(() => {
				activeSavePromises = activeSavePromises.filter(
					(activePromise) => activePromise !== promise
				);
			});
		return promise;
	}

	const saveDebounced = useDebounce(saveCsvAndTrack, 1000);

	function scheduleSave() {
		saveStatus = 'saving';
		void saveDebounced().catch((error) => {
			saveStatus = 'error';
			console.error('Failed to save data.csv', error);
		});
	}

	async function flushPendingSaves() {
		await saveDebounced.runScheduledNow();
		await Promise.allSettled(activeSavePromises);
	}

	onNavigate(() => {
		if (!saveDebounced.pending && activeSavePromises.length === 0) {
			return;
		}
		return flushPendingSaves();
	});

	function clearSelectionRects() {
		for (const rect of selectionRects) rect.remove();
		selectionRects = [];
	}

	function highlight(el: Element, svg: SVGSVGElement, pad = 4) {
		const scale = svg.viewBox.baseVal.width / svg.getBoundingClientRect().width;
		assert(el instanceof SVGGraphicsElement, 'svg must be an SVGSVGElement');
		const rect = createHighlightRect(el, svg, scale, pad * scale);
		if (rect) {
			selectionRects.push(rect);
			appendHighlightToSvg(rect, svg);
		}
	}

	let contextItems: SheetContextMenuItem[] = $state([]);

	function mountSpreadsheet(el: HTMLDivElement) {
		// Read reactive dependencies so attachment re-runs when data loads
		const { data, cols } = spreadsheetData;

		if (!data.length && !cols.length) {
			// Data not loaded yet, wait for it
			return;
		}

		const host = document.createElement('div');
		el.replaceChildren(host);
		let disposed = false;
		const instance = jspreadsheet(host, {
			onload() {
				if (disposed) jspreadsheet.destroy(host as JspreadsheetInstanceElement);
			},
			worksheets: [
				{
					data,
					columns: cols,
					allowInsertColumn: true,
					allowManualInsertColumn: false,
					allowDeleteColumn: true
				}
			],
			// @ts-expect-error Returning false is correct, typing is wrong here. Returning undefined causes contextmenu to not show up
			contextMenu(instance, colIndex, rowIndex, event, items, role, x, y) {
				contextItems = defaultContextMenuItems(instance, x, y, role);
				instance.element.dispatchEvent(
					new CustomEvent('contextmenu', {
						detail: {
							colIndex,
							rowIndex,
							event,
							items,
							role,
							x,
							y
						}
					})
				);

				return false;
			},
			onselection(
				_instance,
				borderLeftIndex,
				borderTopIndex,
				borderRightIndex,
				borderBottomIndex,
				_origin
			) {
				// This could be nicer
				const width = svgsToShow[0]?.getBoundingClientRect().width || 480;
				let scrollTo = 0;
				if (borderTopIndex == 1) {
					scrollTo = width / 2;
				} else if (borderTopIndex > 1) {
					scrollTo = width * (borderTopIndex - 1) + width / 2;
				}
				scrollEl.scrollTo(scrollTo, 0);
				clearSelectionRects();
				const headers = spreadsheet[0].getHeaders(true) as string[];
				for (let x = borderLeftIndex; x <= borderRightIndex; x++) {
					for (let y = borderTopIndex; y <= borderBottomIndex; y++) {
						const target = svgsToShow[y].getElementById(getVisibleSvgElementId(headers[x]));
						if (target) {
							highlight(target, svgsToShow[y]);
						}
					}
				}
				selection = {
					borderLeftIndex,
					borderTopIndex,
					borderRightIndex,
					borderBottomIndex
				};
			},
			onbeforedeletecolumn(_instance, removedColumns) {
				for (const colI of removedColumns) {
					const col = spreadsheet[0].getHeaders(true)[colI];
					if (col) {
						const svgCol = svgData.get(col);
						if (svgCol) {
							deletedSvgColumns.push(svgCol.title);
							for (const card of cards) {
								card.images.delete(col);
								updateCardSvgColumn(card, col, svgCol.data[0]);
							}
						}
					}
				}
				return true;
			},
			oninsertrow(_instance, rows) {
				const rowsData = rows.map((row) => row.data.map((x) => String(x ?? '')));
				const minRow = Math.min(...rows.map((row) => row.row || 0));
				const newCards = rowsData.map(generateCard);
				cards = [...cards.slice(0, minRow), ...newCards, ...cards.slice(minRow, cards.length)];
				scheduleSave();
			},
			onafterchanges(_worksheet, _records) {
				scheduleSave();
			},
			ondeleterow(_instance, removedRows) {
				const filteredOutCards = removedRows.map((row) => cards[row]);
				cards = cards.filter((card) => !filteredOutCards.includes(card));
				scheduleSave();
			},
			oneditionstart(_worksheet, cell, x, y) {
				cell.oninput = (e) => {
					if (e.target != null) {
						assert(
							e.target instanceof HTMLInputElement,
							'Expected event target to be an HTMLInputElement'
						);
						const value = e.target.value.toString();
						if (isImageColumn(x)) {
							updateSpreadsheetDataValue(x, y, value);
							scheduleSave();
						}
						addImageAndUpdateSvg(x, y, value);
					}
				};
			},
			onchange(_instance, cell, colIndex, rowIndex, newValue, _oldValue) {
				cell.oninput = null;
				if (typeof colIndex == 'string') {
					colIndex = parseFloat(colIndex);
				}
				if (typeof rowIndex == 'string') {
					rowIndex = parseFloat(rowIndex);
				}
				addImageAndUpdateSvg(colIndex, rowIndex, newValue.toString());
			},
			onsort(_instance, _colIndex, _order, _newOrderValues) {
				//TODO
			},

			onblur(_worksheet) {
				clearSelectionRects();
			}
		});

		// Store the spreadsheet instance globally for other functions to access
		spreadsheet = instance;
		if (spreadsheetData.generatedFromTemplates && !savedGeneratedCsv) {
			savedGeneratedCsv = true;
			void saveCsvAndTrack();
		}

		return () => {
			disposed = true;
			jspreadsheet.destroy(host as JspreadsheetInstanceElement);
			host.remove();
		};
	}

	function addImageAndUpdateSvg(x: number, y: number, value: string) {
		const headers = spreadsheet[0].getHeaders(true) as string[];
		if (isImageColumn(x)) {
			const card = cards[y];
			const column = headers[x];
			const paths = imagePaths;
			card.images.set(column, value);
			void resolveSessionImageReference(project.session, projectName, value).then((url) => {
				if (card.images.get(column) !== value || imagePaths !== paths) return;
				paths.set(value, url);
				updateCardSvgColumn(card, column, value);
			});
			return;
		}
		updateCardSvgColumn(cards[y], headers[x], value);
	}

	function isImageColumn(x: number) {
		const columns = spreadsheet[0].getConfig()?.columns ?? [];
		return columns[x]?.type === ImageEditor;
	}

	function updateSpreadsheetDataValue(x: number, y: number, value: string) {
		const data = spreadsheet[0].getConfig()?.data as CellValue[][] | undefined;
		if (!data?.[y]) return;
		data[y][x] = value;
	}

	function attachSVG(svg: SVGSVGElement): Attachment {
		return (element) => {
			element.appendChild(svg);
			svg.setAttribute('preserveAspectRatio', 'xMidYMid meet');
			Object.assign(svg.style, {
				display: 'block',
				width: 'auto',
				height: 'auto',
				maxWidth: '100%'
			});
			return () => {
				element.removeChild(svg);
			};
		};
	}

	function highlightColumn(col: string) {
		const column = svgData.get(col);
		if (!column) {
			throw new Error(`Column ${col} not found in svgData.cols`);
		}
		for (const svg of svgsToShow) {
			const target = svg.getElementById(getVisibleSvgElementId(col));
			if (target) highlight(target, svg);
		}
	}

	function addColumn(col: string) {
		clearSelectionRects();
		const column = svgData.get(col);
		if (!column) {
			throw new Error(`Column ${col} not found in svgData.cols`);
		}
		deletedSvgColumns = deletedSvgColumns.filter((c) => c !== col);
		const data = Array(cards.length).fill((column.data[0] as CellValue) || '');
		const result = spreadsheet[0].insertColumn(
			1,
			spreadsheet[0].getHeaders(true).length, // how many columns
			false, // insert *after* column 1
			[
				{
					title: col,
					type: column.type,
					width: 120
				}
			]
		);
		assert(result !== false, 'Failed to insert column into spreadsheet');
		spreadsheet[0].setColumnData(
			spreadsheet[0].getHeaders(true).length - 1,
			Array(cards.length).fill((column.data[0] as CellValue) || '')
		);

		for (const card of cards) updateCardSvgColumn(card, col, data[0]);
		scheduleSave();
	}

	function appendRow() {
		const worksheet = spreadsheet[0];
		if (!worksheet) return;
		const headers = worksheet.getHeaders(true) as string[];
		const row = headers.map((_, index) => (index === 0 ? crypto.randomUUID() : ''));
		const result = worksheet.insertRow(row);
		assert(result !== false, 'Failed to insert row into spreadsheet');
	}

	function appendColumn() {
		const worksheet = spreadsheet[0];
		if (!worksheet) return;
		const headers = worksheet.getHeaders(true) as string[];
		const title = `Column ${headers.length}`;
		const data = Array(cards.length).fill('');
		const result = worksheet.insertColumn(data, headers.length - 1, false, [
			{
				title,
				type: 'text',
				width: 120
			}
		]);
		assert(result !== false, 'Failed to insert column into spreadsheet');
		scheduleSave();
	}

	let selection: {
		borderLeftIndex: number;
		borderTopIndex: number;
		borderRightIndex: number;
		borderBottomIndex: number;
	} | null = $state(null);
</script>

<main class="flex w-full flex-col">
	<Toolbar
		{deletedSvgColumns}
		onAddColumn={addColumn}
		onHover={highlightColumn}
		onExitHover={(_x) => clearSelectionRects()}
		{flip}
		{selection}
		{showFront}
		editorPath={`/games/${projectName}/decks/${cardName}/editor`}
		spreadsheet={spreadsheet[0]}
		svgTemplate={activeSide.template}
		{imagePaths}
		status={saveStatus === 'saving' ? 'Saving' : saveStatus === 'error' ? undefined : 'Saved'}
		statusError={saveStatus === 'error' ? 'Error' : null}
	></Toolbar>

	<div class="flex flex-col gap-4 p-4">
		<div class="min-w-0">
			<div
				{@attach mountPreviews}
				class="flex w-full max-w-full flex-nowrap gap-2 overflow-x-auto overflow-y-hidden scroll-smooth rounded-md border whitespace-nowrap"
				data-card-previews
				{@attach cardPreviewPresence}
			>
				{#each svgsToShow as svg, i (svg.id)}
					<!-- svelte-ignore a11y_no_static_element_interactions -->
					<!-- ignore for now, should this then just be a button? -->
					<!-- svelte-ignore a11y_click_events_have_key_events -->
					<div
						onclick={(e) => {
							const headers = spreadsheet[0].getHeaders(true) as string[];
							let node: EventTarget | null = e.target;
							let id: string | null = null;
							while (node && node !== e.currentTarget) {
								if (node instanceof Element) {
									const res = node.id;
									if (findVisibleHeaderIndex(res, headers) !== -1) {
										id = node.id;
										break;
									}
								}
								node = (node as Element).parentElement;
							}
							let index = -1;
							if (id) {
								index = findVisibleHeaderIndex(id, headers);
							}
							if (index !== -1) {
								spreadsheet[0].updateSelectionFromCoords(index, i, index, i);
								const cell = spreadsheet[0].getCellFromCoords(index, i);
								spreadsheet[0].openEditor(cell, false, e);
							} else {
								spreadsheet[0].updateSelectionFromCoords(null, i, null, i);
							}
						}}
						class="h-full shrink-0 rounded-lg border-8 border-zinc-950"
						{@attach attachSVG(svg)}
					></div>
				{/each}
			</div>
		</div>

		<div class="flex items-start gap-2">
			<div class="grid w-fit grid-cols-[auto_auto] grid-rows-[auto_auto] gap-1">
				<ContextMenu.Root>
					<ContextMenu.Trigger>
						<div id="spreadsheet" {@attach spreadsheetPresence} {@attach mountSpreadsheet}></div>
					</ContextMenu.Trigger>
					<ContextMenu.Content>
						{#each contextItems as item (item)}
							{#if item.type === 'line'}
								<ContextMenu.Separator />
							{:else}
								<ContextMenu.Item onclick={item.onclick}>
									{#if item.icon}
										<item.icon class="mr-2 h-4 w-4" />
									{/if}
									{item.title}
									{#if item.shortcut}
										<ContextMenu.Shortcut>
											{item.shortcut}
										</ContextMenu.Shortcut>
									{/if}
								</ContextMenu.Item>
							{/if}
						{/each}
					</ContextMenu.Content>
				</ContextMenu.Root>
				<Button
					variant="outline"
					size="icon-sm"
					class="self-center"
					aria-label="Append column"
					title="Append column"
					onclick={appendColumn}
				>
					<PlusIcon class="size-4" />
				</Button>
				<Button
					variant="outline"
					size="icon-sm"
					class="justify-self-center"
					aria-label="Append row"
					title="Append row"
					onclick={appendRow}
				>
					<PlusIcon class="size-4" />
				</Button>
			</div>
		</div>
	</div>
</main>
