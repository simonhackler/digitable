export function projectViewSearch(current: URL, target = new URL('/', current)): string {
	for (const key of ['checkpoint', 'baseline']) {
		const value = current.searchParams.get(key);
		if (value) target.searchParams.set(key, value);
	}
	return target.search;
}

export function projectViewHref(href: string, current: URL): string {
	const target = new URL(href, current);
	return `${target.pathname}${projectViewSearch(current, target)}`;
}
