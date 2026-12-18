// The /api/* routes of the viewer server. They start agents and show local paths, so each request passes one check first.
import { timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { isAbsolute, join, resolve, sep } from 'node:path';

import { LabelError, saveLabel } from '../core/labels.ts';
import type { LabelledEval } from '../core/labels.ts';

import { LaunchError } from './launcher.ts';
import type { Launcher, Suite } from './launcher.ts';
import type { Rechecker } from './rechecker.ts';
import { searchParams } from './search.ts';
import type { SearchResult } from './search.ts';

const MAX_BODY = 64 * 1024;

class HttpError extends Error {
	status: number;
	constructor(status: number, message: string) {
		super(message);
		this.status = status;
	}
}

// A web page can point its own domain at 127.0.0.1 (DNS rebinding). The Host header then names that domain.
export function allowedHost(host: string | undefined, port: number) {
	return host === `127.0.0.1:${port}` || host === `localhost:${port}`;
}

// The page carries the token of this server. Another site cannot read the page, so it cannot know the token.
export function withToken(html: string, token: string): string {
	return html.replace('</head>', () => `<meta name="launch-token" content="${token}"></head>`);
}

function sameToken(given: string | string[] | undefined, token: string): boolean {
	if (typeof given !== 'string') return false;
	const [a, b] = [Buffer.from(given), Buffer.from(token)];
	return a.length === b.length && timingSafeEqual(a, b);
}

function allowed(request: IncomingMessage, token: string, port: number): boolean {
	const { host, origin } = request.headers;
	if (!allowedHost(host, port) || !sameToken(request.headers['x-launch-token'], token)) return false;
	if (request.method === 'GET') return true;
	// A form or a simple request of another site cannot have this type without a preflight, which this server never answers.
	const type = request.headers['content-type']?.split(';')[0].trim().toLowerCase();
	return (origin === `http://127.0.0.1:${port}` || origin === `http://localhost:${port}`) && type === 'application/json';
}

async function readBody(request: IncomingMessage): Promise<unknown> {
	const parts: Buffer[] = [];
	let size = 0;
	for await (const part of request) {
		size += (part as Buffer).length;
		if (size > MAX_BODY) throw new HttpError(413, 'requête trop longue');
		parts.push(part as Buffer);
	}
	try {
		return JSON.parse(Buffer.concat(parts).toString('utf8'));
	} catch {
		throw new HttpError(400, 'JSON attendu');
	}
}

// The folder of one eval under the evals root, from the `eval` field of a label. This route is the only one that writes in
// the evals, so the check is strict: a relative path of plain names, whose real path stays in the root, with an eval.json.
function evalFolder(root: string, id: unknown): string {
	if (typeof id !== 'string' || !id || id.length > 300 || isAbsolute(id) || /[\\\0]/.test(id)) throw new HttpError(400, 'eval : dossier relatif attendu');
	if (id.split('/').some((part) => part === '' || part === '.' || part === '..')) throw new HttpError(400, 'eval : dossier relatif attendu');
	const folder = resolve(root, id);
	try {
		const real = realpathSync(folder);
		if (real.startsWith(realpathSync(root) + sep) && existsSync(join(real, 'eval.json'))) return real;
	} catch {
		// No such folder: the 404 below.
	}
	throw new HttpError(404, 'évaluation inconnue');
}

function writeLabel(root: string, body: unknown) {
	if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new HttpError(400, 'objet attendu');
	const { eval: id, ...label } = body as Record<string, unknown>;
	const folder = evalFolder(root, id);
	let ev: LabelledEval;
	try {
		ev = JSON.parse(readFileSync(join(folder, 'eval.json'), 'utf8'));
	} catch {
		throw new HttpError(500, 'eval.json illisible');
	}
	if (!Array.isArray(ev?.runs)) throw new HttpError(500, 'eval.json illisible');
	return saveLabel(folder, ev, label);
}

// `search`: the live search over the sessions (search.ts). Absent, the route answers 404.
export type Search = (asked: ReturnType<typeof searchParams>) => SearchResult;
// `evalDir`: the root of the evals, where the labels are written. Absent, the labels route answers 404.
// `rechecker`: reruns the check of the infra failures of one eval. Absent, its routes answer 404.
type Context = { launcher: Launcher; suites: () => Suite[]; token: string; port: number; search?: Search; evalDir?: string; rechecker?: Rechecker };
type Route = { method: string; run: (body: unknown, context: Context, params: URLSearchParams) => unknown };
const ROUTES: Record<string, Route> = {
	'/api/search': {
		method: 'GET',
		run: (_body, { search }, params) => {
			if (!search) throw new HttpError(404, 'inconnu');
			let asked: ReturnType<typeof searchParams>;
			try {
				asked = searchParams(params);
			} catch (error) {
				throw new HttpError(400, (error as Error).message);
			}
			return search(asked);
		}
	},
	'/api/labels': {
		method: 'POST',
		run: (body, { evalDir }) => {
			if (!evalDir) throw new HttpError(404, 'inconnu');
			return writeLabel(evalDir, body);
		}
	},
	'/api/suites': { method: 'GET', run: (_body, { suites }) => suites() },
	'/api/campaigns/current': { method: 'GET', run: (_body, { launcher }) => launcher.current() },
	'/api/campaigns/plan': { method: 'POST', run: (body, { launcher }) => launcher.plan(body) },
	'/api/campaigns': {
		method: 'POST',
		run: (body, { launcher, rechecker }) => {
			// A resume writes the eval.json that a recheck writes.
			if (rechecker?.current().running) throw new HttpError(409, 'une revérification tourne : attendez sa fin');
			return launcher.start(body);
		}
	},
	'/api/recheck': {
		method: 'POST',
		run: (body, { evalDir, rechecker }) => {
			if (!evalDir || !rechecker) throw new HttpError(404, 'inconnu');
			const id = (body as { eval?: unknown } | null)?.eval;
			return rechecker.start(evalFolder(evalDir, id), id as string);
		}
	},
	'/api/recheck/current': {
		method: 'GET',
		run: (_body, { rechecker }) => {
			if (!rechecker) throw new HttpError(404, 'inconnu');
			return rechecker.current();
		}
	},
	'/api/campaigns/current/stop': {
		method: 'POST',
		run: (body, { launcher }) => {
			const now = (body as { now?: unknown } | null)?.now;
			if (typeof now !== 'boolean') throw new HttpError(400, 'now : booléen attendu');
			launcher.stop(now);
			return {};
		}
	}
};

// False when the path is not one of the API.
export async function handleApi(request: IncomingMessage, response: ServerResponse, context: Context): Promise<boolean> {
	const [path, query = ''] = (request.url ?? '/').split('?');
	if (!path.startsWith('/api/')) return false;
	const answer = (status: number, value: unknown) => {
		// A body that was not read to its end: the connection cannot serve another request.
		const close = request.complete ? {} : { connection: 'close' };
		response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...close }).end(JSON.stringify(value));
	};
	try {
		if (!allowed(request, context.token, context.port)) throw new HttpError(403, 'interdit');
		const route = Object.hasOwn(ROUTES, path) ? ROUTES[path] : undefined;
		if (!route) throw new HttpError(404, 'inconnu');
		if (request.method !== route.method) throw new HttpError(405, 'méthode refusée');
		const body = route.method === 'POST' ? await readBody(request) : undefined;
		answer(200, await route.run(body, context, new URLSearchParams(query)));
	} catch (error) {
		answer(error instanceof HttpError || error instanceof LaunchError || error instanceof LabelError ? error.status : 500, { error: (error as Error).message });
	}
	return true;
}
