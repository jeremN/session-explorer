// The page to open after the sign-in. Only a path of this site is allowed, else the home page.
export function safeRedirect(target) {
	if (typeof target !== 'string') return '/';
	if (!target.startsWith('/') || target.startsWith('//') || target.startsWith('/\\')) return '/';
	return target;
}
