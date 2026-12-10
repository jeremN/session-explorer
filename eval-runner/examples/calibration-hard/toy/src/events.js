// A small event emitter. A listener that throws does not stop the other listeners: its error goes to `onError`.

export function createEmitter(onError = (error) => console.error(error)) {
	const listeners = new Map();

	function on(name, listener) {
		if (!listeners.has(name)) listeners.set(name, []);
		listeners.get(name).push(listener);
		return () => off(name, listener);
	}

	function off(name, listener) {
		const list = listeners.get(name);
		if (!list) return;
		const index = list.indexOf(listener);
		if (index >= 0) list.splice(index, 1);
	}

	function once(name, listener) {
		const remove = on(name, (...args) => {
			remove();
			listener(...args);
		});
		return remove;
	}

	function emit(name, ...args) {
		// A copy: a listener can remove itself while the loop runs.
		for (const listener of [...(listeners.get(name) ?? [])]) {
			try {
				listener(...args);
			} catch (error) {
				onError(error);
			}
		}
	}

	return { on, off, once, emit, count: (name) => listeners.get(name)?.length ?? 0 };
}
