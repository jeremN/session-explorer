// The page to open after the sign-in. Only a path of this site is allowed, else the home page.
// The browser drops tabs and line breaks from a URL and reads a backslash as a slash: resolve the target as it does.
const SELF = 'https://self.example';
export function safeRedirect(target) {
	if (typeof target !== 'string' || !target.startsWith('/')) return '/';
	let url;
	try {
		url = new URL(target, SELF);
	} catch {
		// Not a URL at all: the home page.
		return '/';
	}
	if (url.origin !== SELF) return '/';
	return url.pathname + url.search + url.hash;
}
