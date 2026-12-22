import { App, Editor, EditorRange, Modal, normalizePath, Notice, Plugin, PluginSettingTab, requestUrl, RequestUrlResponse, Setting, SettingDefinitionItem, TAbstractFile, TFolder, TFile } from 'obsidian';

interface PluginSettings {
	paperlessUrl: string;
	paperlessAuthToken: string;
	documentStoragePath: string;
	embedDocuments: boolean;
	autoImport: boolean;
	autoImportFolder: string;
	autoCreateShareLinks: boolean;
}

interface PaperlessInsertionData {
	documentId: string;
	range: EditorRange;
}

type FileVersion = 'archive' | 'original';

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Which file version a fresh share link should point at.
// 'archive' is the paperless-ngx default and always yields a PDF that
// Obsidian/PDF++ can render; 'original' keeps upstream's old behaviour.
const DEFAULT_SHARE_FILE_VERSION: FileVersion = 'archive';

const DEFAULT_SETTINGS: PluginSettings = {
	paperlessUrl: '',
	paperlessAuthToken: '',
	documentStoragePath: '',
	embedDocuments: true,
	autoImport: false,
	autoImportFolder: '',
	autoCreateShareLinks: false
}

// Wait for note creation to go quiet before importing, so a sync that creates
// many notes is handled as one batch.
const AUTO_IMPORT_DELAY_MS = 2000;

export default class ObsidianPaperless extends Plugin {
	settings: PluginSettings;
	private newNotePaths = new Set<string>();
	private autoImportTimer: number | null = null;
	private importQueue: Promise<void> = Promise.resolve();
	private unloaded = false;

	onload(): void {
		void this.initialize().catch((error: unknown) => {
			console.error('Paperless plugin failed to load:', error);
			new Notice('Paperless plugin failed to load. Check the console for details.');
		});
	}

	private async initialize(): Promise<void> {
		await this.loadSettings();

		this.addCommand({
			id: 'insert-from-paperless',
			name: 'Insert document',
			editorCallback: (editor: Editor) => {
				new DocumentSelectorModal(this.app, editor, this.settings).open();
			}
		});

		this.addCommand({
			id: 'insert-from-paperless-in-current-folder',
			name: 'Insert document in current folder',
			editorCallback: (editor: Editor) => {
				const activeFile = this.app.workspace.getActiveFile();
				if (!activeFile) {
					new Notice('Open a note before inserting a Paperless document.');
					return;
				}
				new DocumentSelectorModal(this.app, editor, this.settings, 'embed', activeFile.parent?.path ?? '', true).open();
			}
		});

		this.addCommand({
			id: 'insert-link-from-paperless',
			name: 'Insert document link',
			editorCallback: (editor: Editor) => {
				new DocumentSelectorModal(this.app, editor, this.settings, 'link').open();
			}
		});

		this.addCommand({
			id: 'replace-with-paperless',
			name: 'Replace URL with document',
			editorCallback: (editor: Editor) => {
				const paperlessUrl = searchPaperlessUrl(editor, this.settings);
				if (paperlessUrl) {
					void createDocument(this.app, editor, this.settings, paperlessUrl);
				}
			}
		});

		this.addCommand({
			id: 'force-refresh-cache',
			name: 'Refresh document cache',
			callback: () => {
				new Notice('Refreshing paperless cache.');
				// a refresh that cannot reach paperless becomes an unhandled
				// promise rejection and the user sees only "Refreshing...".
				refreshCacheFromPaperless(this.settings, false).catch((error) => {
					new Notice('Failed to refresh cache: ' + errorMessage(error));
					console.error('Paperless refresh failed:', error);
				});
			}
		});

		this.addCommand({
			id: 'import-missing-paperless',
			name: 'Import missing documents',
			editorCallback: async (editor: Editor) => {
				await this.importFromNote(editor.getValue());
			}
		});

		this.addCommand({
			id: 'import-missing-paperless-vault',
			name: 'Import missing documents across vault',
			callback: () => {
				void this.importFromVault().catch((error: unknown) => {
					console.error('Paperless vault import failed:', error);
					new Notice('Paperless vault import failed: ' + errorMessage(error));
				});
			}
		});

		// Obsidian emits "create" for every existing file while the vault loads,
		// so only listen once the layout is ready.
		this.app.workspace.onLayoutReady(() => {
			if (this.unloaded) return;
			this.registerEvent(this.app.vault.on('create', (file) => this.queueNewNote(file)));
		});

		this.addSettingTab(new SettingTab(this.app, this));
	}

	onunload() {
		this.unloaded = true;
		if (this.autoImportTimer !== null) {
			window.clearTimeout(this.autoImportTimer);
		}
	}

	/// Run imports one at a time, so two of them can never create duplicate share
	/// links or placeholder files for the same document.
	private runImport(documentIds: Set<string>, createShareLinks: boolean): Promise<ImportResult> {
		const run = this.importQueue.then(() =>
			importDocuments(this.app, this.settings, documentIds, createShareLinks, () => this.unloaded));
		this.importQueue = run.then(() => undefined, () => undefined);
		return run;
	}

	private async importFromNote(text: string): Promise<void> {
		const referenced = findDocumentReferences(text);
		if (referenced.size === 0) {
			new Notice('No paperless document links found in this note.');
			return;
		}
		const missing = missingDocumentIds(this.app, referenced);
		if (missing.size === 0) {
			new Notice('All paperless documents in this note are already imported.');
			return;
		}
		try {
			new Notice(importSummary(await this.runImport(missing, true)));
		} catch (error) {
			console.error('Paperless import failed:', error);
			new Notice('Paperless import failed: ' + errorMessage(error));
		}
	}

	private async importFromVault(): Promise<void> {
		const missing = await this.findMissingInNotes(this.app.vault.getMarkdownFiles());
		if (missing.size === 0) {
			new Notice('No missing paperless documents found in this vault.');
			return;
		}
		if (!await new ConfirmImportModal(this.app, missing.size).confirm()) {
			return;
		}
		new Notice(`Importing ${missing.size} paperless document(s)...`);
		new Notice(importSummary(await this.runImport(missing, true)));
	}

	private async findMissingInNotes(notes: TFile[]): Promise<Set<string>> {
		const referenced = new Set<string>();
		for (const note of notes) {
			try {
				findDocumentReferences(await this.app.vault.cachedRead(note)).forEach((id) => referenced.add(id));
			} catch (error) {
				// The note may have been moved or deleted in the meantime.
				console.error('Paperless: could not read ' + note.path + ':', error);
			}
		}
		return missingDocumentIds(this.app, referenced);
	}

	private queueNewNote(file: TAbstractFile): void {
		if (!this.settings.autoImport || !(file instanceof TFile) || file.extension !== 'md') {
			return;
		}
		if (!isInFolder(file.path, this.settings.autoImportFolder)) {
			return;
		}
		this.newNotePaths.add(file.path);
		if (this.autoImportTimer !== null) {
			window.clearTimeout(this.autoImportTimer);
		}
		this.autoImportTimer = window.setTimeout(() => {
			this.autoImportTimer = null;
			void this.importFromNewNotes().catch((error: unknown) => {
				console.error('Paperless automatic import failed:', error);
				new Notice('Paperless automatic import failed: ' + errorMessage(error));
			});
		}, AUTO_IMPORT_DELAY_MS);
	}

	private async importFromNewNotes(): Promise<void> {
		const paths = Array.from(this.newNotePaths);
		this.newNotePaths.clear();
		if (!this.settings.autoImport) {
			return;
		}
		const notes = paths
			.map((path) => this.app.vault.getAbstractFileByPath(path))
			.filter((file): file is TFile => file instanceof TFile);
		const missing = await this.findMissingInNotes(notes);
		if (missing.size > 0) {
			new Notice(importSummary(await this.runImport(missing, this.settings.autoCreateShareLinks)));
		}
	}

	async loadSettings(): Promise<void> {
		this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
	}

	async saveSettings(): Promise<void> {
		await this.saveData(this.settings);
	}
}

type ApiObject = Record<string, unknown>;

interface PaperlessTag {
	id: number;
	name: string;
	textColor: string;
	color: string;
}

function isApiObject(value: unknown): value is ApiObject {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function documentId(value: unknown): string | null {
	if (!isApiObject(value)) {
		return null;
	}
	const id = value.id;
	return typeof id === 'string' || typeof id === 'number' ? String(id) : null;
}

function paperlessTag(value: unknown): PaperlessTag | null {
	if (!isApiObject(value) || typeof value.id !== 'number' || typeof value.name !== 'string') {
		return null;
	}
	return {
		id: value.id,
		name: value.name,
		textColor: typeof value.text_color === 'string' ? value.text_color : '',
		color: typeof value.color === 'string' ? value.color : ''
	};
}

const documentCache = new Map<string, ApiObject>();
const tagCache = new Map<number, PaperlessTag>();

// Ids of every cached document, in the order paperless returned them.
let cachedDocumentIds: string[] = [];

// True once documents have been fetched successfully, so opening the modal does
// not re-request them every time. A failed load leaves this false and is retried.
let cacheLoaded = false;

// Non-fatal problems from the last cache refresh, surfaced in the notice.
let refreshWarnings: string[] = [];

// paperless-ngx defaults to 25 results per page; ask for full pages instead.
const PAGE_SIZE = '100';
// Safety stop so a misbehaving "next" chain cannot loop forever.
const MAX_PAGES = 50;

// PDF++ only treats a note as an external pdf ("dummy pdf file") when the file
// holds a single URL and stays within this size, so a .pdf extension is only
// safe to use when the share link we write fits.
// See https://ryotaushio.github.io/obsidian-pdf-plus/external-pdf-files.html
const DUMMY_FILE_MAX_BYTES = 300;

/// Request headers for the paperless API.
function authHeaders(settings: PluginSettings, headers: Record<string, string> = {}): Record<string, string> {
	return Object.assign({'Authorization': 'token ' + settings.paperlessAuthToken}, headers);
}

/// Build the URL for a given page, keeping every other query parameter.
/// Pages are derived from the URL we were configured with instead of the
/// server's "next" link: behind a reverse proxy paperless can build "next" from
/// a host that is only reachable inside the docker network, which the plugin
/// cannot connect to (ERR_CONNECTION_REFUSED), and it can also downgrade https
/// to http. Deriving the page URL ourselves keeps every request on the
/// configured address.
function pageUrl(url: string, page: number): string {
	const u = new URL(url);
	u.searchParams.set('page', String(page));
	return u.toString();
}

/// Items from a paginated response: "results" (api version >= 10) or the legacy
/// "all" id list on older instances.
function extractItems(body: unknown): unknown[] {
	if (!isApiObject(body)) {
		return [];
	}
	if (Array.isArray(body.results)) {
		return body.results;
	}
	if (Array.isArray(body.all)) {
		return body.all;
	}
	return [];
}

/// Fetch every item of a paginated paperless endpoint. Stops when the reported
/// count is reached, so nothing is silently capped at the default 25 per page.
async function fetchAllResults(settings: PluginSettings, url: string, headers: Record<string, string> = {}, what = 'results'): Promise<unknown[]> {
	const first: RequestUrlResponse = await requestUrl({url: url, headers: authHeaders(settings, headers)});
	if (first.status != 200) {
		throw new Error('paperless returned status ' + first.status + ' for ' + url);
	}

	const body: unknown = first.json;
	if (Array.isArray(body)) {
		// Unpaginated endpoint
		return body.slice();
	}

	let items = extractItems(body);
	const count = isApiObject(body) && typeof body.count === 'number' ? body.count : items.length;

	for (let page = 2; items.length < count && page <= MAX_PAGES; page++) {
		const result: RequestUrlResponse = await requestUrl({url: pageUrl(url, page), headers: authHeaders(settings, headers)});
		if (result.status != 200) {
			throw new Error('paperless returned status ' + result.status + ' for page ' + page + ' of ' + what);
		}
		const more = extractItems(result.json);
		if (more.length === 0) {
			break;
		}
		items = items.concat(more);
	}

	return items;
}

/// Newest first, matching upstream's ordering. Defensive about its input so an
/// empty or partially populated cache can never throw.
function sortDocumentIds(ids: string[] | null | undefined): string[] {
	return (ids || []).slice().sort((a, b) => {return +a - +b}).reverse();
}

async function testConnection(settings: PluginSettings) {
	new Notice("Testing connection to " + settings.paperlessUrl)
	const url = new URL(settings.paperlessUrl + '/api/documents/');
	try {
		const result = await requestUrl({
			url: url.toString(),
			headers: {
				'Authorization': 'token ' + settings.paperlessAuthToken
			}
		})
		if (result.status == 200 && isApiObject(result.json) && Array.isArray(result.json.results)) {
			new Notice("Connection successful")
		}
	} catch(exception) {
		new Notice("Failed to connect to " + settings.paperlessUrl + " - check the console for additional information.")
		console.error('Failed connection to', url, exception);
	}
}

async function refreshCacheFromPaperless(settings: PluginSettings, silent=true) {
	refreshWarnings = [];
	// Documents: paginated since paperless-ngx 0.x. Fetch every page and read
	// ids from "results" (api version >= 10) or the legacy "all" id list.
	const docUrl = settings.paperlessUrl + '/api/documents/?format=json&page_size=' + PAGE_SIZE;
	const documents = await fetchAllResults(settings, docUrl, {}, 'documents');
	cachedDocumentIds = documents.map(documentId).filter((id): id is string => id !== null);
	documentCache.clear();
	for (const document of documents) {
		const id = documentId(document);
		if (id !== null && isApiObject(document)) {
			documentCache.set(id, document);
		}
	}
	cacheLoaded = true;

	// Cache data relating to tags. No "version" is pinned here: pinning a fixed
	// version breaks the request on newer paperless builds, whose allowed
	// versions moved past the pinned one (issue #33), while omitting the header
	// lets DRF fall back to the instance default, which works on old and new.
	// A failure here must not report the whole refresh as failed: documents are
	// already cached, and tag filtering is a secondary feature. Keep whatever
	// tags were cached before rather than clearing them.
	const tagUrl = settings.paperlessUrl + '/api/tags/?format=json&page_size=' + PAGE_SIZE;
	try {
		const tags = await fetchAllResults(settings, tagUrl, {}, 'tags');
		if (tags.length > 0) {
			tagCache.clear();
			for (const current of tags) {
				const tag = paperlessTag(current);
				if (tag) {
					tagCache.set(tag.id, tag);
				}
			}
		}
	} catch (error) {
		console.error('Paperless: fetching tags failed, keeping any cached tags:', error);
		refreshWarnings.push('tags could not be loaded (' + errorMessage(error) + ')');
	}
	if(!silent) {
		const suffix = refreshWarnings.length > 0 ? ' (' + refreshWarnings.join('; ') + ')' : '';
		new Notice('Paperless cache refresh completed. Found ' + cachedDocumentIds.length + ' documents and ' + tagCache.size + ' tags.' + suffix);
	}
}

/// Find the word under the cursor (we can't use editor.wordAt because we want everything between two whitespace characters)
function wordAtCursor(editor: Editor): EditorRange | null {
	const cursor = editor.getCursor();
	const line = editor.getLine(cursor.line);

	const wordRegex = /\S+/g;
	let match: RegExpExecArray | null;

	while ((match = wordRegex.exec(line)) !== null) {
		const start = match.index;
		const end = start + match[0].length;
		if (cursor.ch >= start && cursor.ch <= end) {
			return {
				from: { line: cursor.line, ch: start },
				to: { line: cursor.line, ch: end }
			};
		}
	}

	return null;
}

/// Search the Paperless URL from selection / cursor position
function searchPaperlessUrl(editor: Editor, settings: PluginSettings): PaperlessInsertionData | null {
	const wordRange = wordAtCursor(editor);
	if (wordRange === null) {
		return null;
	}

	const text = editor.getRange(wordRange.from, wordRange.to)

	// find documentId in the selection using a regex
	const normalizedUrl = new URL(settings.paperlessUrl).toString();
	const quotedUrl = escapeRegExp(normalizedUrl);
	const urlVariants = [
		`${quotedUrl}api/documents/(\\d+)/preview`,
		`${quotedUrl}documents/(\\d+)/details`
	];

	// find a matching URL variant
	for (const regex of urlVariants) {
		const match = text.match(regex);
		if (match) {
			return {
				documentId: match[1],
				range: wordRange
			};
		}
	}

	// also match [[paperless-{id}.pdf]] wiki links
	const wikiLinkMatch = text.match(/\[\[paperless-(\d+)\.pdf\]\]/);
	if (wikiLinkMatch) {
		return {
			documentId: wikiLinkMatch[1],
			range: wordRange
		};
	}

	// nothing found
	return null;
}

interface VersionChoice {
	version: FileVersion;
	hasArchive: boolean;
	originalName: string | null;
	archivedName: string | null;
}

/// Look up a document's metadata. Returns null if it cannot be read.
async function fetchDocumentInfo(settings: PluginSettings, documentId: string): Promise<ApiObject | null> {
	const url = new URL(settings.paperlessUrl + '/api/documents/' + documentId + '/?format=json');
	try {
		const result = await requestUrl({
			url: url.toString(),
			headers: {
				'Authorization': 'token ' + settings.paperlessAuthToken
			}
		})
		if (result.status != 200) {
			console.error('An exception occurred in fetchDocumentInfo. Response:', result);
			return null;
		}
		return isApiObject(result.json) ? result.json : null;
	} catch (e) {
		console.error("An exception occurred in fetchDocumentInfo. Exception: " + e);
		return null;
	}
}

/// Decide which file version should be used for a document.
/// Prefers the archived version, which paperless-ngx always stores as a pdf, so
/// documents whose original is not a pdf (docx, odt, images, ...) can still be
/// displayed by Obsidian. Falls back to the original file when there is no
/// archive to use.
async function resolveFileVersion(settings: PluginSettings, documentId: string): Promise<VersionChoice> {
	const doc = await fetchDocumentInfo(settings, documentId);
	if (doc === null) {
		// Metadata unreadable (permission, transient error, very old instance).
		// Trust the paperless default rather than forcing "original".
		return {version: DEFAULT_SHARE_FILE_VERSION, hasArchive: false, originalName: null, archivedName: null};
	}

	const originalName = typeof doc.original_file_name === 'string' ? doc.original_file_name : null;
	const archivedName = typeof doc.archived_file_name === 'string' ? doc.archived_file_name : null;

	if (archivedName && (!originalName || archivedName != originalName)) {
		// A separate archived version exists, i.e. the original is not a pdf.
		return {version: 'archive', hasArchive: true, originalName, archivedName};
	}

	return {version: 'original', hasArchive: !!archivedName, originalName, archivedName};
}

/// Find the share link we previously created for this document version.
/// file_version is part of the share link API since paperless-ngx 2.0; on older
/// instances the field is absent and can only be matched loosely.
function shareLinkItems(json: unknown): ApiObject[] {
	if (Array.isArray(json)) {
		return json.filter(isApiObject);
	}
	if (isApiObject(json) && Array.isArray(json.results)) {
		return json.results.filter(isApiObject);
	}
	return [];
}

function findExistingLink(json: unknown, version: FileVersion): ApiObject | null {
	const items = shareLinkItems(json);

	for (const item of items) {
		if (item.expiration == null && item.file_version === version) {
			return item;
		}
	}

	// Instances predating the file_version field served share links from the
	// original file, so such a link is only a valid match for that version.
	if (version === 'original') {
		for (const item of items) {
			if (item.expiration == null && item.file_version === undefined) {
				return item;
			}
		}
	}

	return null;
}

function makeShareUrl(settings: PluginSettings, slug: string): URL {
	return new URL(settings.paperlessUrl + '/share/' + slug);
}

async function getExistingShareLink(settings: PluginSettings, documentId: string, fileVersion: FileVersion = DEFAULT_SHARE_FILE_VERSION): Promise<{url: URL, fileVersion: FileVersion} | null> {
	const url = new URL(settings.paperlessUrl + '/api/documents/' + documentId + '/share_links/?format=json');
	let result;
	try {
		result = await requestUrl({
			url: url.toString(),
			headers: {
				'Authorization': 'token ' + settings.paperlessAuthToken
			}
		})
		if (result.status != 200) {
			console.error('An exception occurred in getExistingShareLink. Response:', result);
			return null;
		}
		const item = findExistingLink(result.json, fileVersion);
		if (item && typeof item.slug === 'string') {
			return {url: makeShareUrl(settings, item.slug), fileVersion: fileVersion};
		}
	} catch (e) {
		console.error('An exception occurred in getExistingShareLink.', e, result);
	}

	return null;
}

async function createShareLink(settings: PluginSettings, documentId: string, fileVersion: FileVersion = DEFAULT_SHARE_FILE_VERSION) {
	const url = new URL(settings.paperlessUrl + '/api/share_links/');
	let result;
	try {
		result = await requestUrl({
			url: url.toString(),
			method: 'POST',
			contentType: 'application/json',
			body: JSON.stringify({ document: documentId, file_version: fileVersion }),
			headers: {
				'Authorization': 'token ' + settings.paperlessAuthToken
			}
		})
		if (result.status === 201 && isApiObject(result.json) && typeof result.json.slug === 'string') {
			return result.json.slug;
		}
	} catch (e) {
		console.error('An exception occurred in createShareLink.', e, result);
	}

	return null;
}

async function getShareLink(settings: PluginSettings, documentId: string, fileVersion: FileVersion = DEFAULT_SHARE_FILE_VERSION, createIfMissing = true) {
	let link = await getExistingShareLink(settings, documentId, fileVersion);
	if (!link && createIfMissing) {
		await createShareLink(settings, documentId, fileVersion);
		link = await getExistingShareLink(settings, documentId, fileVersion);
		if (link == null) {
			// Sometimes this takes a while, give it five immediate retries before giving up.
			for (let i = 0; i < 5; i++) {
				link = await getExistingShareLink(settings, documentId, fileVersion);
				if (link) {
					break;
				}
			}
		}
	}
	return link;
}

/// Resolve a share link that Obsidian can actually display: prefer the archived
/// pdf version and fall back to the original file only when the archive cannot
/// be used.
async function resolveShareLink(settings: PluginSettings, documentId: string, createIfMissing = true) {
	const choice = await resolveFileVersion(settings, documentId);
	const fallback: FileVersion = choice.version === 'archive' ? 'original' : 'archive';

	let link = await getShareLink(settings, documentId, choice.version, createIfMissing);
	if (!link) {
		link = await getShareLink(settings, documentId, fallback, createIfMissing);
	}

	if (!link) {
		return null;
	}

	// Decide the extension from what the link will actually serve. "An archive
	// exists" is NOT the same question as "a pdf will be served": a document that
	// was uploaded as a pdf often has no separate archived version at all
	// (paperless skips archiving when the original is already pdf/a), and in that
	// case the original *is* a pdf. Getting this wrong names a pdf-backed note
	// .share.md, and a .md note holding a URL is not a PDF++ dummy file, so
	// Obsidian just shows a link that opens in the browser.
	const servedVersion: FileVersion = link.fileVersion;
	const originalName: string | null = choice.originalName;
	const servesArchive = servedVersion === 'archive';
	const originalIsPdf = /\.pdf$/i.test(originalName || '');
	const servesPdf = servesArchive || originalIsPdf;

	// PDF++ treats a note as an external pdf only when the file holds a single
	// URL within DUMMY_FILE_MAX_BYTES, so the .pdf name is only safe to use when
	// the payload we are about to write actually qualifies.
	const payload = link.url.href;
	const withinPdfPlusLimit = payload.length <= DUMMY_FILE_MAX_BYTES;

	return {
		url: link.url,
		version: servedVersion,
		servesPdf: servesPdf,
		usePdfName: servesPdf && withinPdfPlusLimit,
		payloadLength: payload.length,
	};
}

function createDocumentFilename(documentId: string, extension: string, customName?: string): string {
	const name = customName?.trim();
	if (!name) {
		return 'paperless-' + documentId + extension;
	}
	if (name === '.' || name === '..' || /[\\/:*?"<>|#[\]^]/.test(name)) {
		throw new Error('The custom document name contains invalid characters');
	}
	return name.replace(/\.(pdf|share\.md)$/i, '') + extension;
}

/// Thrown when a document has no usable share link and creating one is not allowed.
class ShareLinkRequiredError extends Error {}

async function ensureDocumentFile(app: App, settings: PluginSettings, documentId: string, folder?: string, customName?: string, createShareLinks = true): Promise<string> {
	const folderPath = normalizePath(folder ?? settings.documentStoragePath).replace(/^\/+/, '');
	if (folderPath && !(app.vault.getAbstractFileByPath(folderPath) instanceof TFolder)) {
		await app.vault.createFolder(folderPath);
	}
	const link = await resolveShareLink(settings, documentId, createShareLinks);
	// An existing link to a non-pdf original cannot satisfy a .pdf reference, but
	// a new link to the archived version might.
	if (!createShareLinks && !link?.usePdfName) {
		throw new ShareLinkRequiredError('No usable existing share link found');
	}
	if (!link) throw new Error('No usable share link found');
	const filename = createDocumentFilename(documentId, link.usePdfName ? '.pdf' : '.share.md', customName);
	const documentPath = folderPath ? folderPath + '/' + filename : filename;
	const existingFile = app.vault.getAbstractFileByPath(documentPath);
	if (existingFile instanceof TFile && customName?.trim()) {
		throw new Error('A file with that custom name already exists');
	}
	if (!(existingFile instanceof TFile)) {
		await app.vault.create(documentPath, link.url.href);
	}
	return filename;
}

async function createDocument(
	app: App,
	editor: Editor,
	settings: PluginSettings,
	paperlessUrl: PaperlessInsertionData,
	folderPath?: string,
	customName?: string
): Promise<boolean> {
	try {
		const filename = await ensureDocumentFile(app, settings, paperlessUrl.documentId, folderPath, customName);
		const linkPrefix = settings.embedDocuments && filename.endsWith('.pdf') ? '![' : '[';
		editor.replaceRange(linkPrefix + '[' + filename + ']]', paperlessUrl.range.from, paperlessUrl.range.to);
		return true;
	} catch (error) {
		console.error('Failed to create Paperless document:', error);
		new Notice('Failed to import Paperless document.');
		return false;
	}
}

/// Document ids of every [[paperless-ID.pdf]] reference, embedded or not,
/// including ones with a subpath (#page=2) or an alias.
function findDocumentReferences(text: string): Set<string> {
	const documentIds = new Set<string>();
	for (const match of text.matchAll(/\[\[paperless-(\d+)\.pdf(?:#[^[\]|]*)?(?:\|[^[\]]*)?\]\]/g)) {
		documentIds.add(match[1]);
	}
	return documentIds;
}

/// The ids without a placeholder file. Obsidian resolves these references by file
/// name, so a placeholder counts wherever it is in the vault.
function missingDocumentIds(app: App, documentIds: Set<string>): Set<string> {
	const names = new Set(app.vault.getFiles().map((file) => file.name));
	return new Set(Array.from(documentIds).filter((id) =>
		!names.has(createDocumentFilename(id, '.pdf')) && !names.has(createDocumentFilename(id, '.share.md'))));
}

function isInFolder(path: string, folder: string): boolean {
	const folderPath = normalizePath(folder.trim()).replace(/^\/+/, '');
	return folderPath === '' || path.startsWith(folderPath + '/');
}

interface ImportResult {
	imported: number;
	needShareLink: number;
	failed: number;
}

async function importDocuments(app: App, settings: PluginSettings, documentIds: Set<string>, createShareLinks: boolean, isCancelled: () => boolean): Promise<ImportResult> {
	const result: ImportResult = {imported: 0, needShareLink: 0, failed: 0};
	// An import that ran before this one may have created some of the files.
	const missing = missingDocumentIds(app, documentIds);
	if (missing.size === 0) {
		return result;
	}

	// Fail once here if paperless is unreachable or rejects the token, instead of
	// going through several failing requests for each document.
	await requestUrl({url: settings.paperlessUrl + '/api/documents/?format=json&page_size=1', headers: authHeaders(settings)});

	for (const documentId of missing) {
		if (isCancelled()) {
			break;
		}
		try {
			await ensureDocumentFile(app, settings, documentId, undefined, undefined, createShareLinks);
			result.imported++;
		} catch (error) {
			if (error instanceof ShareLinkRequiredError) {
				result.needShareLink++;
				continue;
			}
			result.failed++;
			console.error('Failed to import Paperless document ' + documentId + ':', error);
		}
	}
	return result;
}

function importSummary(result: ImportResult): string {
	let summary = `Imported ${result.imported} paperless document(s).`;
	if (result.needShareLink > 0) {
		summary += ` Skipped ${result.needShareLink} without a usable share link. Run "Import missing documents" to create links, or allow it in the settings.`;
	}
	if (result.failed > 0) {
		summary += ` Failed: ${result.failed}. Check the console for details.`;
	}
	return summary;
}

async function insertDocumentLink(editor: Editor, settings: PluginSettings, documentId: string) {
	const url = new URL(settings.paperlessUrl + '/api/documents/' + documentId + '/');
	const cursor = editor.getCursor();
	let title = 'Document ' + documentId;
	try {
		const result = await requestUrl({
			url: url.toString(),
			headers: { 'Authorization': 'token ' + settings.paperlessAuthToken }
		});
		if (result.status === 200 && isApiObject(result.json) && typeof result.json.title === 'string') {
			title = result.json.title;
		}
	} catch (e) {
		console.error('Failed to fetch document title:', e);
	}
	const detailUrl = new URL(settings.paperlessUrl + '/documents/' + documentId + '/details');
	editor.replaceRange('[' + title + '](' + detailUrl.href + ')', cursor, cursor);
}

async function searchPaperlessDocuments(settings: PluginSettings, searchQuery: string, tagIds: number[] = []): Promise<string[]> {
	let urlStr = settings.paperlessUrl + '/api/documents/?format=json&page_size=' + PAGE_SIZE;
	if (searchQuery) {
		urlStr += '&text=' + encodeURIComponent(searchQuery);
	}
	if (tagIds.length > 0) {
		urlStr += '&tags__id__all=' + tagIds.join(',');
	}
	const url = new URL(urlStr);
	try {
		const documents = await fetchAllResults(settings, url.toString(), {}, 'search results');
		return documents.map(documentId).filter((id): id is string => id !== null);
	} catch (error) {
		console.error('Error searching Paperless:', error);
		throw error;
	}
}

class ConfirmImportModal extends Modal {
	private documentCount: number;
	private resolveConfirm: ((confirmed: boolean) => void) | null = null;

	constructor(app: App, documentCount: number) {
		super(app);
		this.documentCount = documentCount;
	}

	confirm(): Promise<boolean> {
		return new Promise((resolve) => {
			this.resolveConfirm = resolve;
			this.open();
		});
	}

	onOpen() {
		this.titleEl.setText('Import missing documents');
		this.contentEl.createEl('p', {
			text: `Found ${this.documentCount} missing document(s). Importing creates a share link for each one that does not have one yet. Anyone who has a share link and can reach your paperless server can open the document without signing in.`
		});
		new Setting(this.contentEl)
			.addButton(button => button.setButtonText('Cancel').onClick(() => this.close()))
			.addButton(button => button.setButtonText('Import').setCta().onClick(() => {
				this.resolveConfirm?.(true);
				this.resolveConfirm = null;
				this.close();
			}));
	}

	onClose() {
		this.contentEl.empty();
		this.resolveConfirm?.(false);
		this.resolveConfirm = null;
	}
}

class DocumentNameModal extends Modal {
	private resolveName: ((name: string | null) => void) | null = null;

	getName(): Promise<string | null> {
		return new Promise((resolve) => {
			this.resolveName = resolve;
			this.open();
		});
	}

	onOpen() {
		this.titleEl.setText('Name document');
		const input = this.contentEl.createEl('input', {
			type: 'text',
			placeholder: 'Optional custom name'
		});
		input.focus();

		const buttons = this.contentEl.createDiv();
		const insertButton = buttons.createEl('button', { text: 'Insert' });
		const finish = (name: string | null) => {
			this.resolveName?.(name);
			this.resolveName = null;
			this.close();
		};

		insertButton.onclick = () => finish(input.value);
		input.addEventListener('keydown', (event) => {
			if (event.key === 'Enter') {
				finish(input.value);
			}
		});
	}

	onClose() {
		this.contentEl.empty();
		this.resolveName?.(null);
		this.resolveName = null;
	}
}

class DocumentSelectorModal extends Modal {
	editor: Editor;
	settings: PluginSettings;
	mode: 'embed' | 'link';
	folderPath: string | undefined;
	promptForCustomName: boolean;
	currentPage: number;
	batchSize: number;
	loadedAssets: Map<number, HTMLElement>;
	scrollContainer: HTMLElement | null;
	isLoading: boolean;
	scrollTimeout: number | null;
	searchTimeout: number | null;
	searchGeneration: number;
	selectedTags: Set<number>;
	availableDocumentIds: string[];
	closeDropdownHandler: ((e: Event) => void) | null;

	constructor(app: App, editor: Editor, settings: PluginSettings, mode: 'embed' | 'link' = 'embed', folderPath?: string, promptForCustomName = false) {
		super(app);
		this.editor = editor;
		this.settings = settings;
		this.mode = mode;
		this.folderPath = folderPath;
		this.promptForCustomName = promptForCustomName;
		this.currentPage = 0;
		this.batchSize = 6;
		this.loadedAssets = new Map();
		this.scrollContainer = null;
		this.isLoading = false;
		this.scrollTimeout = null;
		this.searchTimeout = null;
		this.searchGeneration = 0;
		this.selectedTags = new Set();
		this.availableDocumentIds = [];
		this.closeDropdownHandler = null;
	}

	async displayThumbnail(imgElement: HTMLImageElement, documentId: string) {
		const thumbUrl = this.settings.paperlessUrl + '/api/documents/' + documentId + '/thumb/';
		const result = await requestUrl({
			url: thumbUrl.toString(),
			headers: {
				'Authorization': 'token ' + this.settings.paperlessAuthToken
			}
		})
		imgElement.src = URL.createObjectURL(new Blob([result.arrayBuffer]));
	}

	async displayTags(tagDiv: HTMLDivElement, documentId: string): Promise<void> {
		let tags = documentCache.get(documentId)?.tags;
		if (!Array.isArray(tags)) {
			try {
				const result = await requestUrl({
					url: this.settings.paperlessUrl + '/api/documents/' + documentId + '/',
					headers: {'Authorization': 'token ' + this.settings.paperlessAuthToken}
				});
				if (result.status === 200) {
					if (isApiObject(result.json)) {
						documentCache.set(documentId, result.json);
						tags = result.json.tags;
					}
				}
			} catch (error) {
				console.error('Failed to fetch tags for Paperless document ' + documentId + ':', error);
			}
		}
		if (!Array.isArray(tags)) {
			console.warn('No cached tags found for Paperless document ' + documentId);
			return;
		}
		for (const tagId of tags) {
			if (typeof tagId !== 'number') {
				continue;
			}
			const currentTag = tagDiv.createDiv();
			const tagData = tagCache.get(tagId);
			if (!tagData) {
				continue;
			}
			const tagStr = currentTag.createSpan({text: tagData.name});
			tagStr.setCssStyles({color: tagData.textColor, fontSize: '0.7em'});
			currentTag.setCssStyles({background: tagData.color, borderRadius: '8px', padding: '2px', marginTop: '1px', marginRight: '5px'})
		}
	}

	onOpen(): void {
		void this.openSelector().catch((error: unknown) => {
			console.error('Paperless document selector failed to open:', error);
			new Notice('Paperless document selector failed to open. Check the console for details.');
		});
	}

	private async openSelector(): Promise<void> {
		const {contentEl} = this;
		if (!cacheLoaded) {
			try {
				await refreshCacheFromPaperless(this.settings);
			} catch (error) {
				console.error('Paperless: initial cache load failed:', error);
				new Notice('Paperless: could not load documents. ' +
					errorMessage(error) +
					' Use the refresh button to retry.');
			}
		}

		// Create header with title and refresh button
		const header = contentEl.createDiv({cls: 'obsidian-paperless-header'});

		const titleDiv = header.createDiv({cls: 'obsidian-paperless-title'});
		titleDiv.setText(this.mode === 'link' ? 'Insert document link' : 'Insert document');

		// Search box in header
		const searchInput = header.createEl('input', {
			type: 'text',
			placeholder: 'Search documents...',
			cls: 'obsidian-paperless-search-input'
		});

		// Tag filter button and dropdown
		const tagFilterContainer = header.createDiv({cls: 'obsidian-paperless-tag-filter'});

		const tagFilterButton = tagFilterContainer.createEl('button', {
			text: 'Tags',
			cls: 'obsidian-paperless-tag-button'
		});

		const tagDropdown = tagFilterContainer.createDiv({cls: 'obsidian-paperless-tag-dropdown'});

		// Populate tag dropdown
		const tags = Array.from(tagCache.entries())
			.sort((a, b) => a[1].name.localeCompare(b[1].name));
		for (const [tagId, tagData] of tags) {
			const tagItem = tagDropdown.createDiv({cls: 'obsidian-paperless-tag-item'});

			const checkbox = tagItem.createEl('input', {type: 'checkbox'});

			const tagLabel = tagItem.createSpan({text: tagData.name});
			tagLabel.setCssProps({
				color: tagData.textColor,
				background: tagData.color
			});

			const updateTagSelection = () => {
				if (checkbox.checked) {
					this.selectedTags.add(tagId);
				} else {
					this.selectedTags.delete(tagId);
				}
				// Update button text to show count
				tagFilterButton.setText(this.selectedTags.size > 0 ? `Tags (${this.selectedTags.size})` : 'Tags');
				// Close dropdown
				tagDropdown.classList.remove('is-visible');
				// Trigger search with new tag filter
				searchInput.dispatchEvent(new Event('input'));
			};

			checkbox.onclick = (e) => {
				e.stopPropagation();
				updateTagSelection();
			};

			tagItem.onclick = (e) => {
				e.stopPropagation();
				checkbox.checked = !checkbox.checked;
				updateTagSelection();
			};
		}

		// instead of leaving the user staring at a silently empty dropdown
		if (tags.length === 0) {
			const emptyItem = tagDropdown.createDiv({cls: 'obsidian-paperless-tag-empty'});
			emptyItem.setText('No tags available');
		}

		// Toggle dropdown visibility. setCssStyles is used rather than a bare
		// style assignment because the stylesheet sets `display: none`.
		tagFilterButton.onclick = (e) => {
			e.stopPropagation();
			tagDropdown.classList.toggle('is-visible');
		};

		// Close dropdown when clicking outside. The dropdown lives inside
		// contentEl, so a listener on contentEl would also receive clicks from
		// the dropdown's own items and close it immediately. Listen on document
		// and stop the event at the dropdown instead. Modal is not a Component,
		// so the listener is removed manually in onClose().
		this.closeDropdownHandler = (e: Event) => {
			if (e.target && tagFilterContainer.contains(e.target as Node)) {
				return;
			}
			tagDropdown.classList.remove('is-visible');
		};
		document.addEventListener('click', this.closeDropdownHandler);
		tagDropdown.addEventListener('click', (e) => e.stopPropagation());

		const refreshButton = header.createEl('button', {
			text: '\u21bb',
			cls: 'obsidian-paperless-refresh-button'
		});
		refreshButton.onclick = async () => {
			refreshButton.disabled = true;
			refreshButton.setText('Loading...');
			try {
				await refreshCacheFromPaperless(this.settings, false);
				// Reload the modal
				this.onClose();
				void this.onOpen();
			} catch (error) {
				// message, so API failures are visible in the UI too
				new Notice('Failed to refresh cache: ' + errorMessage(error));
				console.error('Refresh failed:', error);
				refreshButton.disabled = false;
				refreshButton.setText('\u21bb Refresh');
			}
		};

		const totalWidth = contentEl.innerWidth;
		this.availableDocumentIds = sortDocumentIds(cachedDocumentIds);
		const totalAssets = this.availableDocumentIds.length;

		// Create scroll container
		this.scrollContainer = contentEl.createDiv({cls: 'obsidian-paperless-scroll-container'});
		this.scrollContainer.setAttribute('data-paperless-modal-content', 'true');
		const row = this.scrollContainer.createDiv({cls: 'obsidian-paperless-row'});
		const leftColumn = row.createDiv({cls: 'obsidian-paperless-column'});
		const rightColumn = row.createDiv({cls: 'obsidian-paperless-column'});
		const left = leftColumn.createDiv({cls: 'obsidian-paperless-column-content'});
		const right = rightColumn.createDiv({cls: 'obsidian-paperless-column-content'});

		// Create loading indicator inside scroll container
		const loadingDiv = this.scrollContainer.createDiv({cls: 'obsidian-paperless-loading is-hidden'});
		loadingDiv.setText(`Showing ${Math.min(Math.max(this.batchSize * 3, 20), totalAssets)} of ${totalAssets} documents. Scroll to load more.`);

		searchInput.addEventListener('input', (e) => {
			const requestId = ++this.searchGeneration;
			if (this.searchTimeout) {
				window.activeWindow.clearTimeout(this.searchTimeout);
			}

			// Debounce: wait 500ms after user stops typing
			this.searchTimeout = window.activeWindow.setTimeout(() => {
				void (async () => {
				if (requestId !== this.searchGeneration) return;
				const searchQuery = (e.target as HTMLInputElement).value.trim();

			if (searchQuery === '' && this.selectedTags.size === 0) {
				// Reset to cached results
				this.availableDocumentIds = sortDocumentIds(cachedDocumentIds);
			} else {
				// Perform search
				// focus after each keystroke (issue #33)
				loadingDiv.setText('Searching...');
				loadingDiv.classList.remove('is-hidden');

				try {
					const tagIds = Array.from(this.selectedTags);
					const searchResults = await searchPaperlessDocuments(this.settings, searchQuery, tagIds);
					if (requestId !== this.searchGeneration) return;
					this.availableDocumentIds = sortDocumentIds(searchResults);
				} catch (error) {
					if (requestId !== this.searchGeneration) return;
					new Notice('Failed to search documents');
					console.error('Search failed:', error);
					loadingDiv.classList.add('is-hidden');
				} finally {
					loadingDiv.classList.add('is-hidden');
				}
			}
				this.currentPage = 0;
				this.loadedAssets.clear();
				left.empty();
				right.empty();

				// Scroll to top
				if (this.scrollContainer) {
					this.scrollContainer.scrollTop = 0;
				}

			// Initial load: load more items to ensure scrollbar appears on large screens
			const initialBatchSize = Math.max(this.batchSize * 3, 20);
			this.loadBatch(left, right, totalWidth, this.availableDocumentIds, 0, Math.min(initialBatchSize, this.availableDocumentIds.length), loadingDiv);
				})().catch((error) => {
					console.error('Paperless document search failed:', error);
					new Notice('Failed to search documents');
					loadingDiv.classList.add('is-hidden');
				});
			}, 500);
		});

		// Setup scroll listener with throttling
		this.setupScrollListener(left, right, totalWidth, loadingDiv);

		// Initial load: load more items to ensure scrollbar appears on large screens
		const initialBatchSize = Math.max(this.batchSize * 3, 20); // Load at least 20 items initially
		this.loadBatch(left, right, totalWidth, this.availableDocumentIds, 0, Math.min(initialBatchSize, totalAssets), loadingDiv);

	}

	private setupScrollListener(left: HTMLElement, right: HTMLElement, totalWidth: number, loadingDiv: HTMLElement) {
		if (!this.scrollContainer) return;

		this.scrollContainer.addEventListener('scroll', () => {
			if (this.scrollTimeout) {
				window.activeWindow.clearTimeout(this.scrollTimeout);
			}

			this.scrollTimeout = window.activeWindow.setTimeout(() => {
				this.checkAndLoadMore(left, right, totalWidth, loadingDiv);
			}, 150); // Throttle to 150ms
		});
	}

	private checkAndLoadMore(left: HTMLElement, right: HTMLElement, totalWidth: number, loadingDiv: HTMLElement) {
		if (!this.scrollContainer || this.isLoading || this.currentPage >= this.availableDocumentIds.length) {
			return;
		}

		const scrollTop = this.scrollContainer.scrollTop;
		const scrollHeight = this.scrollContainer.scrollHeight;
		const clientHeight = this.scrollContainer.clientHeight;
		const scrollPercentage = (scrollTop + clientHeight) / scrollHeight;

		// Load more when user scrolls past 60% or when near bottom
		if (scrollPercentage > 0.6 || (scrollHeight - (scrollTop + clientHeight) < 300)) {
			const endIndex = Math.min(this.currentPage + this.batchSize, this.availableDocumentIds.length);
			this.loadBatch(left, right, totalWidth, this.availableDocumentIds, this.currentPage, endIndex, loadingDiv);
		}
	}

	private loadBatch(left: HTMLElement, right: HTMLElement, totalWidth: number, availableDocumentIds: string[], startIndex: number, endIndex: number, loadingDiv: HTMLElement) {
		if (this.isLoading || startIndex >= availableDocumentIds.length) return;

		this.isLoading = true;
		loadingDiv.classList.remove('is-hidden');

		for (let i = startIndex; i < endIndex; i++) {
			if (this.loadedAssets.has(i)) continue;

			const documentId = availableDocumentIds[i];
			const targetColumn = (i & 1) ? right : left;
			const overallDiv = targetColumn.createDiv({cls: 'obsidian-paperless-overallDiv'});
			const imageDiv = overallDiv.createDiv({cls: 'obsidian-paperless-imageDiv'});
			const tagDiv = overallDiv.createDiv({cls: 'obsidian-paperless-tagDiv'});

			void this.displayTags(tagDiv, documentId).catch((error) => {
				console.error('Failed to display Paperless document tags:', error);
			});

			const imgElement = imageDiv.createEl('img');
			imgElement.width = (totalWidth / 2) - 5;
			imgElement.onclick = async () => {
				if (this.mode === 'link') {
					await insertDocumentLink(this.editor, this.settings, documentId);
				} else {
					const customName = this.promptForCustomName
						? await new DocumentNameModal(this.app).getName()
						: '';
					if (customName === null) {
						return;
					}
					const cursor = this.editor.getCursor();
					const documentInfo: PaperlessInsertionData = {
						documentId: documentId,
						range: {
							from: { line: cursor.line, ch: cursor.ch },
							to: { line: cursor.line, ch: cursor.ch }
						}
					};

					const created = await createDocument(
						this.app,
						this.editor,
						this.settings,
						documentInfo,
						this.folderPath,
						customName
					);

					if (!created) {
						return;
					}
				}
				overallDiv.setCssStyles({ opacity: '0.5' });
			};
			imgElement.onerror = () => {
				overallDiv.setText('Failed to load');
			};

			this.displayThumbnail(imgElement, documentId).catch((error) => {
				console.error('Failed to load thumbnail for Paperless document ' + documentId + ':', error);
				overallDiv.setText('Failed to load');
			});
			this.loadedAssets.set(i, overallDiv);
		}

		this.currentPage = endIndex;
		loadingDiv.setText(`Showing ${endIndex} of ${availableDocumentIds.length} documents. Scroll to load more.`);

		window.activeWindow.setTimeout(() => {
			this.isLoading = false;
			if (endIndex >= availableDocumentIds.length) {
				loadingDiv.classList.add('is-hidden');
			}
		}, 100);
	}

	onClose() {
		this.isLoading = false;
		this.scrollContainer = null;
		this.searchGeneration++;
		if (this.scrollTimeout) {
			window.activeWindow.clearTimeout(this.scrollTimeout);
		}
		if (this.searchTimeout) {
			window.activeWindow.clearTimeout(this.searchTimeout);
		}
		if (this.closeDropdownHandler) {
			document.removeEventListener('click', this.closeDropdownHandler);
			this.closeDropdownHandler = null;
		}
		this.loadedAssets.clear();
		const {contentEl} = this;
		contentEl.empty();
	}
}

class SettingTab extends PluginSettingTab {
	plugin: ObsidianPaperless;

	constructor(app: App, plugin: ObsidianPaperless) {
		super(app, plugin);
		this.plugin = plugin;
	}

	display(): void {
		const {containerEl} = this;
		containerEl.empty();
		this.renderPaperlessUrl(new Setting(containerEl));
		this.renderAuthToken(new Setting(containerEl));
		this.renderDocumentStoragePath(new Setting(containerEl));
		this.renderEmbedDocuments(new Setting(containerEl));
		this.renderAutoImport(new Setting(containerEl));
		this.renderAutoImportFolder(new Setting(containerEl));
		this.renderAutoCreateShareLinks(new Setting(containerEl));
		this.renderTestConnection(new Setting(containerEl));
	}

	getSettingDefinitions(): SettingDefinitionItem[] {
		return [
			{
				name: 'Paperless URL',
				desc: 'Full URL to your paperless instance.',
				render: (setting: Setting) => this.renderPaperlessUrl(setting)
			},
			{
				name: 'Paperless authentication token',
				desc: 'Token obtained using https://docs.paperless-ngx.com/api/#authorization',
				render: (setting: Setting) => this.renderAuthToken(setting)
			},
			{
				name: 'Document storage path',
				desc: 'Location for stored documents.',
				render: (setting: Setting) => this.renderDocumentStoragePath(setting)
			},
			{
				name: 'Embed documents',
				desc: 'When enabled, new documents are inserted as embedded PDFs (![[...]]). Otherwise as links ([[...]]).',
				render: (setting: Setting) => this.renderEmbedDocuments(setting)
			},
			{
				name: 'Automatically import missing documents',
				desc: 'When a note is created that references a paperless PDF, such as ![[paperless-364.pdf]], create the missing PDF++ file for it.',
				render: (setting: Setting) => this.renderAutoImport(setting)
			},
			{
				name: 'Automatic import folder',
				desc: 'Only import automatically for new notes in this folder and its subfolders. Leave empty for the whole vault.',
				render: (setting: Setting) => this.renderAutoImportFolder(setting)
			},
			{
				name: 'Automatically create share links',
				desc: 'Let the automatic import create share links. Anyone who has a share link and can reach your paperless server can open the document without signing in. When disabled, only documents that already have a share link are imported automatically.',
				render: (setting: Setting) => this.renderAutoCreateShareLinks(setting)
			},
			{
				name: 'Test connection',
				desc: 'Validate the connection between obsidian and your paperless instance.',
				render: (setting: Setting) => this.renderTestConnection(setting)
			}
		];
	}

	private renderPaperlessUrl(setting: Setting): void {
		setting.setName('Paperless URL')
			.setDesc('Full URL to your paperless instance.')
			.addText(text => text
				.setValue(this.plugin.settings.paperlessUrl)
				.onChange(async (value) => {
					this.plugin.settings.paperlessUrl = value;
					await this.plugin.saveSettings();
				}));
	}

	private renderAuthToken(setting: Setting): void {
		setting.setName('Paperless authentication token')
			.setDesc('Token obtained using https://docs.paperless-ngx.com/api/#authorization')
			.addText(text => {
				text.setValue(this.plugin.settings.paperlessAuthToken)
					.onChange(async (value) => {
						this.plugin.settings.paperlessAuthToken = value;
						await this.plugin.saveSettings();
					});
				text.inputEl.type = 'password';
			});
	}

	private renderDocumentStoragePath(setting: Setting): void {
		setting.setName('Document storage path')
			.setDesc('Location for stored documents.')
			.addText(text => text
				.setValue(this.plugin.settings.documentStoragePath)
				.onChange(async (value) => {
					this.plugin.settings.documentStoragePath = value;
					await this.plugin.saveSettings();
				}));
	}

	private renderEmbedDocuments(setting: Setting): void {
		setting.setName('Embed documents')
			.setDesc('When enabled, new documents are inserted as embedded PDFs (![[...]]). Otherwise as links ([[...]]).')
			.addToggle(toggle => toggle
				.setValue(this.plugin.settings.embedDocuments)
				.onChange(async (value) => {
					this.plugin.settings.embedDocuments = value;
					await this.plugin.saveSettings();
				}));
	}

	private renderAutoImport(setting: Setting): void {
		setting.setName('Automatically import missing documents')
			.setDesc('When a note is created that references a paperless PDF, such as ![[paperless-364.pdf]], create the missing PDF++ file for it.')
			.addToggle(toggle => toggle
				.setValue(this.plugin.settings.autoImport)
				.onChange(async (value) => {
					this.plugin.settings.autoImport = value;
					await this.plugin.saveSettings();
				}));
	}

	private renderAutoImportFolder(setting: Setting): void {
		setting.setName('Automatic import folder')
			.setDesc('Only import automatically for new notes in this folder and its subfolders. Leave empty for the whole vault.')
			.addText(text => text
				.setValue(this.plugin.settings.autoImportFolder)
				.onChange(async (value) => {
					this.plugin.settings.autoImportFolder = value;
					await this.plugin.saveSettings();
				}));
	}

	private renderAutoCreateShareLinks(setting: Setting): void {
		setting.setName('Automatically create share links')
			.setDesc('Let the automatic import create share links. Anyone who has a share link and can reach your paperless server can open the document without signing in. When disabled, only documents that already have a share link are imported automatically.')
			.addToggle(toggle => toggle
				.setValue(this.plugin.settings.autoCreateShareLinks)
				.onChange(async (value) => {
					this.plugin.settings.autoCreateShareLinks = value;
					await this.plugin.saveSettings();
				}));
	}

	private renderTestConnection(setting: Setting): void {
		setting.setName('Test connection')
			.setDesc('Validate the connection between obsidian and your paperless instance.')
			.addButton(button => {
				button.setButtonText('Test connection');
				button.onClick(() => {
					void testConnection(this.plugin.settings);
				});
			});
	}
}
