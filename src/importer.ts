import { App, Notice, TAbstractFile, TFile } from 'obsidian';
import { FailureLog, findDocumentReferences, forEachLimit, isInFolders, placeholderNames, ShareLinkRequiredError } from './refs';

/** How long a note must stay unchanged before it is checked, so typing does not trigger a check per keystroke. */
const CHANGE_DELAY_MS = 2000;
const IMPORT_CONCURRENCY = 3;
const MAX_ATTEMPTS = 4;
const RETRY_DELAY_MS = 60_000;
/** A document skipped for lacking a share link is only checked again after this long. */
const SKIP_RECHECK_MS = 10 * 60_000;
/** How often the optional scan checks the whole vault for missing placeholders. */
export const PERIODIC_SCAN_MS = 60 * 60_000;

export interface AutoImportSettings {
	autoImport: boolean;
	autoImportFolders: string[];
	importOnStartup: boolean;
	autoCreateShareLinks: boolean;
}

export interface ImportOutcome {
	imported: number;
	/** Documents that already had a placeholder, so nothing was done for them. */
	existing: number;
	skipped: number;
	failed: number;
	/** Documents that failed for the last time in this batch. */
	givenUp: number;
}

export interface AutoImporterOptions {
	app: App;
	settings: () => AutoImportSettings;
	/** Throws if paperless cannot be reached or rejects the token. */
	probe: () => Promise<void>;
	/** Creates the placeholder for one document. Throws if that fails. */
	importDocument: (documentId: string, createShareLinks: boolean) => Promise<void>;
	/** Test hooks. */
	changeDelayMs?: number;
	retryDelayMs?: number;
}

export function isNote(file: TAbstractFile): file is TFile {
	return file instanceof TFile && file.extension === 'md';
}

export function importSummary(outcome: ImportOutcome): string {
	const parts = [`Imported ${outcome.imported} document(s).`];
	if (outcome.existing > 0) {
		parts.push(`${outcome.existing} already had a placeholder.`);
	}
	if (outcome.skipped > 0) {
		parts.push(`Skipped ${outcome.skipped} without a share link.`);
	}
	if (outcome.failed > 0) {
		parts.push(`Failed ${outcome.failed}. Check the console for details.`);
	}
	return parts.join(' ');
}

/**
 * Creates the missing placeholders for notes that change, for notes at startup, and for the
 * manual commands. Everything runs in one queue, so a document is never imported twice at once.
 */
export class AutoImporter {
	private readonly pendingNotes = new Set<string>();
	private readonly retryIds = new Set<string>();
	private readonly failures: FailureLog;
	private readonly changeDelayMs: number;
	private changeTimer: number | null = null;
	private retryTimer: number | null = null;
	private periodicTimer: number | null = null;
	private periodicQueued = false;
	private queue: Promise<void> = Promise.resolve();
	private stopped = false;
	private warnedNoShareLinks = false;
	private warnedUnreachable = false;

	constructor(private readonly options: AutoImporterOptions) {
		this.changeDelayMs = options.changeDelayMs ?? CHANGE_DELAY_MS;
		this.failures = new FailureLog(MAX_ATTEMPTS, options.retryDelayMs ?? RETRY_DELAY_MS);
	}

	/** Called for every created or modified file. Only notes in the automatic import folders are queued. */
	noteChanged(file: TAbstractFile): void {
		const settings = this.options.settings();
		if (this.stopped || !settings.autoImport || !isNote(file) || !isInFolders(file.path, settings.autoImportFolders)) {
			return;
		}
		this.pendingNotes.add(file.path);
		this.scheduleCheck(this.changeDelayMs);
	}

	/** Queues the notes in the automatic import folders, to pick up references made while Obsidian was closed. */
	scanOnStartup(): void {
		const settings = this.options.settings();
		if (this.stopped || !settings.importOnStartup) {
			return;
		}
		for (const file of this.options.app.vault.getMarkdownFiles()) {
			if (isInFolders(file.path, settings.autoImportFolders)) {
				this.pendingNotes.add(file.path);
			}
		}
		this.scheduleCheck(0);
	}

	/**
	 * Turns the hourly vault scan on or off. A scan is skipped while the previous one is
	 * still queued or running, so runs never overlap.
	 */
	setPeriodicScan(enabled: boolean, intervalMs = PERIODIC_SCAN_MS): void {
		if (this.periodicTimer !== null) {
			window.clearInterval(this.periodicTimer);
			this.periodicTimer = null;
		}
		if (!enabled || this.stopped) {
			return;
		}
		this.periodicTimer = window.setInterval(() => this.runPeriodicScan(), intervalMs);
	}

	private runPeriodicScan(): void {
		if (this.stopped || this.periodicQueued) {
			return;
		}
		this.periodicQueued = true;
		const finish = (): void => {
			this.periodicQueued = false;
		};
		this.queue = this.queue
			.then(() => this.scanVault())
			.then(finish, (error: unknown) => {
				finish();
				console.error('Paperless periodic scan failed:', error);
			});
	}

	/** Imports missing placeholders for every note in the vault. Creates share links only if that setting is on. */
	private async scanVault(): Promise<void> {
		const documentIds = await this.referencedIds(this.options.app.vault.getMarkdownFiles());
		if (this.stopped) {
			return;
		}
		const missing = this.missingDocuments(documentIds).filter((id) => this.failures.canAttempt(id, Date.now()));
		if (missing.length === 0) {
			return;
		}
		try {
			const outcome = await this.importBatch(missing, this.options.settings().autoCreateShareLinks);
			if (outcome.skipped > 0 && !this.warnedNoShareLinks) {
				this.warnedNoShareLinks = true;
				new Notice('The scheduled scan found documents without a share link, so no placeholder was created for them. Turn on "Automatically create share links" to create them.');
			}
		} catch (error) {
			if (!this.warnedUnreachable) {
				this.warnedUnreachable = true;
				new Notice('Paperless could not be reached. The scheduled scan will try again.');
			}
			console.error('Paperless scheduled scan: server unreachable:', error);
		}
	}

	/** Stops all timers and drops pending work. Called when the plugin unloads. */
	unload(): void {
		this.stopped = true;
		this.setPeriodicScan(false);
		if (this.changeTimer !== null) {
			window.clearTimeout(this.changeTimer);
			this.changeTimer = null;
		}
		if (this.retryTimer !== null) {
			window.clearTimeout(this.retryTimer);
			this.retryTimer = null;
		}
		this.pendingNotes.clear();
		this.retryIds.clear();
	}

	/** Document ids referenced by the notes. Notes that cannot be read are skipped. */
	async referencedIds(notes: TFile[]): Promise<Set<string>> {
		const documentIds = new Set<string>();
		for (const note of notes) {
			try {
				for (const id of findDocumentReferences(await this.options.app.vault.cachedRead(note))) {
					documentIds.add(id);
				}
			} catch (error) {
				console.error('Paperless: could not read ' + note.path + ':', error);
			}
		}
		return documentIds;
	}

	/** The ids that have no placeholder yet. A placeholder anywhere in the vault counts. */
	missingDocuments(documentIds: Iterable<string>): string[] {
		const names = new Set(this.options.app.vault.getFiles().map((file) => file.name));
		const missing: string[] = [];
		for (const id of documentIds) {
			if (!placeholderNames(id).some((name) => names.has(name))) {
				missing.push(id);
			}
		}
		return missing;
	}

	/**
	 * Imports the documents that have no placeholder yet, now. Used by the manual commands,
	 * which ignore failure waits and always create share links.
	 */
	importNow(documentIds: Iterable<string>, createShareLinks = true): Promise<ImportOutcome> {
		const ids = Array.from(new Set(documentIds));
		const run = this.queue.then(async () => {
			const missing = this.missingDocuments(ids);
			this.failures.reset(missing);
			const outcome = await this.importBatch(missing, createShareLinks);
			outcome.existing = ids.length - missing.length;
			return outcome;
		});
		this.queue = run.then(() => undefined, () => undefined);
		return run;
	}

	private scheduleCheck(delayMs: number): void {
		if (this.changeTimer !== null) {
			window.clearTimeout(this.changeTimer);
		}
		this.changeTimer = window.setTimeout(() => {
			this.changeTimer = null;
			this.enqueueCheck();
		}, delayMs);
	}

	private enqueueCheck(): void {
		if (this.stopped) {
			return;
		}
		const paths = Array.from(this.pendingNotes);
		this.pendingNotes.clear();
		this.queue = this.queue.then(() => this.checkNotes(paths)).catch((error: unknown) => {
			console.error('Paperless automatic import failed:', error);
		});
	}

	private async checkNotes(paths: string[]): Promise<void> {
		const documentIds = new Set(this.retryIds);
		this.retryIds.clear();
		const notes: TFile[] = [];
		for (const path of paths) {
			const file = this.options.app.vault.getAbstractFileByPath(path);
			if (file instanceof TFile) {
				notes.push(file);
			}
		}
		for (const id of await this.referencedIds(notes)) {
			documentIds.add(id);
		}
		if (this.stopped) {
			return;
		}

		const now = Date.now();
		const due: string[] = [];
		for (const id of this.missingDocuments(documentIds)) {
			if (this.failures.canAttempt(id, now)) {
				due.push(id);
			} else if (this.failures.isWaiting(id, now)) {
				this.retryIds.add(id);
			}
		}
		this.scheduleRetry();
		if (due.length === 0) {
			return;
		}

		let outcome: ImportOutcome;
		try {
			outcome = await this.importBatch(due, this.options.settings().autoCreateShareLinks);
		} catch (error) {
			// Quiet by default: one notice per outage, and the documents are retried.
			if (!this.warnedUnreachable) {
				this.warnedUnreachable = true;
				new Notice('Paperless could not be reached. Automatic import will try again.');
			}
			console.error('Paperless automatic import: server unreachable:', error);
			return;
		}
		this.warnedUnreachable = false;

		if (outcome.skipped > 0 && !this.warnedNoShareLinks) {
			this.warnedNoShareLinks = true;
			new Notice('Some new notes reference documents without a share link, so no placeholder was created for them. Turn on "Automatically create share links" to create them, or run "Import missing documents across vault".');
		}
		if (outcome.givenUp > 0) {
			new Notice(`${outcome.givenUp} document(s) could not be imported after ${MAX_ATTEMPTS} attempts. Run "Import missing documents across vault" to try again.`);
		}
	}

	/** Imports the documents with a limited number of requests at once. Throws if paperless cannot be reached. */
	private async importBatch(documentIds: string[], createShareLinks: boolean): Promise<ImportOutcome> {
		const outcome: ImportOutcome = {imported: 0, existing: 0, skipped: 0, failed: 0, givenUp: 0};
		if (documentIds.length === 0) {
			return outcome;
		}
		try {
			await this.options.probe();
		} catch (error) {
			for (const id of documentIds) {
				this.recordFailure(id);
			}
			throw error;
		}

		await forEachLimit(documentIds, IMPORT_CONCURRENCY, async (documentId) => {
			if (this.stopped) {
				return;
			}
			try {
				await this.options.importDocument(documentId, createShareLinks);
				this.failures.succeed(documentId);
				outcome.imported++;
			} catch (error) {
				if (error instanceof ShareLinkRequiredError) {
					this.failures.defer(documentId, Date.now(), SKIP_RECHECK_MS);
					outcome.skipped++;
					return;
				}
				outcome.failed++;
				console.error('Failed to import Paperless document ' + documentId + ':', error);
				if (this.recordFailure(documentId)) {
					outcome.givenUp++;
				}
			}
		});
		return outcome;
	}

	/** Records a failure and schedules a retry. Returns true if the document is now given up. */
	private recordFailure(documentId: string): boolean {
		this.failures.fail(documentId, Date.now());
		const givenUp = this.failures.isGivenUp(documentId);
		if (!givenUp) {
			this.retryIds.add(documentId);
		}
		this.scheduleRetry();
		return givenUp;
	}

	private scheduleRetry(): void {
		const at = this.failures.nextAttemptAt(this.retryIds, Date.now());
		if (at === null || this.stopped) {
			return;
		}
		if (this.retryTimer !== null) {
			window.clearTimeout(this.retryTimer);
		}
		this.retryTimer = window.setTimeout(() => {
			this.retryTimer = null;
			if (this.retryIds.size > 0) {
				this.enqueueCheck();
			}
		}, Math.max(at - Date.now(), 1));
	}
}
