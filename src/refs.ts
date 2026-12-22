// Helpers for the automatic import. They do not use the obsidian module, so they can be tested directly.

/** Thrown when a document has no share link that can be used as a PDF placeholder. */
export class ShareLinkRequiredError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'ShareLinkRequiredError';
	}
}

/** Document ids of every `[[paperless-ID.pdf]]` reference, embedded or not. Subpaths and aliases are allowed. */
export function findDocumentReferences(text: string): Set<string> {
	const documentIds = new Set<string>();
	for (const match of text.matchAll(/\[\[paperless-(\d+)\.pdf(?:#[^[\]|]*)?(?:\|[^[\]]*)?\]\]/g)) {
		documentIds.add(match[1]);
	}
	return documentIds;
}

/** The file names a document's placeholder can have. Obsidian resolves links by name, so any of them counts. */
export function placeholderNames(documentId: string): string[] {
	return ['paperless-' + documentId + '.pdf', 'paperless-' + documentId + '.share.md'];
}

/** Folders from the settings text, one per line, as normalized vault paths. Duplicates are dropped. */
export function parseFolderList(text: string): string[] {
	const folders: string[] = [];
	for (const line of text.split(/\r?\n/)) {
		const folder = line.trim().replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^\/+|\/+$/g, '');
		if (folder !== '' && !folders.includes(folder)) {
			folders.push(folder);
		}
	}
	return folders;
}

/** Whether a vault path is in one of the folders or a subfolder. No folders means the whole vault. */
export function isInFolders(path: string, folders: readonly string[]): boolean {
	return folders.length === 0 || folders.some((folder) => path.startsWith(folder + '/'));
}

/** Runs the task for every item, with at most `limit` running at once. Tasks must not throw. */
export async function forEachLimit<T>(items: readonly T[], limit: number, task: (item: T) => Promise<void>): Promise<void> {
	let next = 0;
	const worker = async (): Promise<void> => {
		while (next < items.length) {
			const item = items[next];
			next++;
			await task(item);
		}
	};
	await Promise.all(Array.from({length: Math.min(limit, items.length)}, worker));
}

interface Attempts {
	attempts: number;
	nextAt: number;
}

/**
 * Tracks documents that could not be imported. A failure waits before the next attempt,
 * doubling each time, and after `maxAttempts` failures the document is not tried again
 * until a manual import resets it. A deferred document waits without counting as a failure.
 */
export class FailureLog {
	private readonly entries = new Map<string, Attempts>();

	constructor(
		private readonly maxAttempts: number,
		private readonly baseDelayMs: number,
		private readonly maxDelayMs = 30 * 60_000,
	) {}

	/** Whether the document may be tried now. */
	canAttempt(documentId: string, now: number): boolean {
		const entry = this.entries.get(documentId);
		return entry === undefined || (entry.attempts < this.maxAttempts && now >= entry.nextAt);
	}

	/** Whether the document failed and is waiting for its next attempt. */
	isWaiting(documentId: string, now: number): boolean {
		const entry = this.entries.get(documentId);
		return entry !== undefined && entry.attempts > 0 && entry.attempts < this.maxAttempts && now < entry.nextAt;
	}

	isGivenUp(documentId: string): boolean {
		const entry = this.entries.get(documentId);
		return entry !== undefined && entry.attempts >= this.maxAttempts;
	}

	fail(documentId: string, now: number): void {
		const attempts = (this.entries.get(documentId)?.attempts ?? 0) + 1;
		const delay = Math.min(this.baseDelayMs * 2 ** (attempts - 1), this.maxDelayMs);
		this.entries.set(documentId, {attempts, nextAt: now + delay});
	}

	defer(documentId: string, now: number, delayMs: number): void {
		const attempts = this.entries.get(documentId)?.attempts ?? 0;
		this.entries.set(documentId, {attempts, nextAt: now + delayMs});
	}

	succeed(documentId: string): void {
		this.entries.delete(documentId);
	}

	reset(documentIds: Iterable<string>): void {
		for (const documentId of documentIds) {
			this.entries.delete(documentId);
		}
	}

	/** The earliest time at which one of the documents that failed may be tried again, or `null` if none will. */
	nextAttemptAt(documentIds: Iterable<string>, now: number): number | null {
		let earliest: number | null = null;
		for (const documentId of documentIds) {
			const entry = this.entries.get(documentId);
			if (entry === undefined || entry.attempts === 0 || entry.attempts >= this.maxAttempts) {
				continue;
			}
			const at = Math.max(entry.nextAt, now);
			earliest = earliest === null ? at : Math.min(earliest, at);
		}
		return earliest;
	}
}
