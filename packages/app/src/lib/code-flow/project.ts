import draft from 'boardgame-server/src/rules/draft.mts?raw';
import { findNode } from './model';
import { ruleTitle, type RuleKey } from './rules';
import type { Analysis } from './source';

// Start with the actual registered implementation. Project files resolve the
// local generated setup; a later project edit never mutates the server module.
export const western = draft
	.replace("'@digitable/western-cards/setup'", "'./setup/setup.generated'")
	.replace("'./contract'", "'boardgame-server/src/rules/contract'");

export function newGame(name: string) {
	return `import type { Game } from 'boardgame.io';

export const game: Game = {
	name: ${JSON.stringify(name)},
	metadata: { label: ${JSON.stringify(name)} },
	phases: {
		playing: { start: true, turn: {}, moves: {} }
	}
};
`;
}

export function pendingRules({ project, elements }: Analysis) {
	return Object.entries(elements).flatMap(([id, item]) =>
		Object.entries(item.rules).flatMap(([key, rule]) => {
			if (rule.status !== 'missing' && rule.status !== 'review') return [];
			if (item.sourceId && elements[item.sourceId].transitionIds?.[item.priority!] !== id)
				return [];
			const owner = findNode(project, item.sourceId ?? id);
			const label =
				owner?.kind === 'turn' ? findNode(project, owner.parentId!)?.label : owner?.label;
			return [
				{
					id,
					key: key as RuleKey,
					title: ruleTitle(key as RuleKey, owner?.kind),
					name: item.sourceId
						? `${label} · ${item.label || `Transition ${item.priority! + 1}`}`
						: label,
					status: rule.status
				}
			];
		})
	);
}
