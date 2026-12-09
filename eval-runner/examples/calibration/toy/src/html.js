// Escapes a text for an HTML element or a quoted attribute.
const ENTITIES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

export function escapeHtml(text) {
	return String(text).replace(/[&<>"']/g, (char) => ENTITIES[char]);
}

// The title of a book as an HTML heading.
export function titleHtml(book) {
	return `<h2 class="title">${escapeHtml(book.title)}</h2>`;
}
