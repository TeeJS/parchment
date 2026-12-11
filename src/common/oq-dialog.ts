/*

open-quake Dialog
=================

A Parchment browser Dialog whose persistent file store is the host's real filesystem, reached over
HTTP through open-quake's `/app-api/` byte store (served by the if-player drop-in app's server.js).

Stock Parchment stores saves in the browser's localStorage (see asyncglk's WebStorageProvider),
which is per-origin and therefore lost whenever the served page's origin changes. open-quake wants
in-game SAVE/RESTORE to land as real, portable save files on the PC. So we keep asyncglk's dialog
machinery (the download provider, the /tmp session store, the Svelte file-picker) and swap only the
persistent provider: instead of localStorage, OqApiProvider moves the raw save bytes to disk via
four verbs on /app-api/ (save-write / save-read / save-list / save-delete).

Everything lives here, in Parchment's own src -- the asyncglk submodule is left pristine (its commits
can't go to this fork anyway). options.ts constructs `new OpenQuakeDialog()` in place of the stock
`ProviderBasedBrowserDialog`.

Contract (locked with the server.js author):
  POST /app-api/save-write?game=&slot=   body = raw save bytes            -> {ok:true}   (overwrites)
  GET  /app-api/save-read?game=&slot=                                     -> {ok:true, b64} | {ok:false}
  GET  /app-api/save-list?game=                                           -> {ok:true, slots:[{slot,size,mtime}]}
  POST /app-api/save-delete?game=&slot=                                   -> {ok:true}
The `slot` is the full save filename (extension included, e.g. "mygame.glksave"); the server stores
it verbatim under saves/<game>/. URLs are same-origin root-relative so the router's origin gate and
Referer-based app identification both pass.

Copyright (c) 2026 Thomas Schmitz
MIT licenced

*/

import path from 'path-browserify-esm'

import {show_alert_dialog} from '../upstream/asyncglk/src/common/browser.js'
import {parse_base64} from '../upstream/asyncglk/src/common/file/browser.js'
import type {DownloadOptions, ProgressCallback} from '../upstream/asyncglk/src/common/file/interface.js'
import type {DialogDirectories, DialogOptions} from '../upstream/asyncglk/src/dialog/common/interface.js'
import {DialogController} from '../upstream/asyncglk/src/dialog/browser/browser.js'
import {NullProvider} from '../upstream/asyncglk/src/dialog/browser/common.js'
import {DownloadProvider} from '../upstream/asyncglk/src/dialog/browser/download.js'
import type {BrowseableProvider, BrowserDialog, FileData, FilesMetadata, Provider} from '../upstream/asyncglk/src/dialog/browser/interface.js'
import {WebStorageProvider} from '../upstream/asyncglk/src/dialog/browser/storage.js'

const API_BASE = '/app-api/'

/** The reserved autosave filename (Tier-2 pseudo-autosave). Full name incl. extension, so it round-
 *  trips through the byte store verbatim and is easy for app.js to spot in a save-list. */
const AUTOSLOT = '__auto.glksave'

/**
 * The bridge app.js uses to drive silent (pseudo-)autosaves and resume-restores. The if-player page
 * fires the game's own SAVE/RESTORE (via its line-input bridge); begin() makes the very next
 * Dialog.prompt() resolve to a fixed slot with NO file picker shown, so the operation is invisible.
 * It is one-shot: consumed by the next prompt(), so it can never leak into a later manual save.
 */
export interface OqSaves {
    /** Make the next Dialog.prompt() silently return `<working>/<slot>` (slot = full filename incl ext). */
    begin(slot: string): void
    /** The exact game identifier the provider passes as save-write?game= (derived from the story name). */
    readonly game: string
    /** The canonical autosave filename on disk, e.g. "__auto.glksave". */
    readonly autoSlot: string
}

interface ListedSlot {
    slot: string
    size: number
    mtime: number
}

/** Split a Glk file path like `/usr/<game>/<slot>` into its game + slot components. */
function split_usr_path(file_path: string): {game: string, slot: string} | null {
    const m = /^\/usr\/([^/]+)\/(.+)$/.exec(file_path)
    if (!m) {
        return null
    }
    // Saves are flat files inside the working dir; a nested path can't be represented as a single
    // path-safe slot, so leave it for the next provider rather than mangle it.
    if (m[2].includes('/')) {
        return null
    }
    return {game: m[1], slot: m[2]}
}

/**
 * A persistent provider backed by open-quake's /app-api/ byte store (real files on disk), handling
 * everything under `/usr` (the Dialog working directory where saves, data files and transcripts live)
 * and cascading anything else to the next provider.
 */
export class OqApiProvider implements BrowseableProvider {
    browseable = true
    private dirs: DialogDirectories
    next: Provider = new NullProvider()
    private path_prefix = '/usr'

    constructor(dirs: DialogDirectories) {
        this.dirs = dirs
    }

    private handles(file_path: string): boolean {
        return file_path.startsWith(this.path_prefix)
    }

    /** The current game folder name, derived from the working dir (`/usr/<game>`). */
    private current_game(): string {
        const m = /^\/usr\/([^/]+)/.exec(this.dirs.working)
        return m ? m[1] : ''
    }

    private async api_json(url: string, init?: RequestInit): Promise<any> {
        const res = await fetch(url, init)
        if (!res.ok) {
            throw new Error(`/app-api/ request failed (${res.status})`)
        }
        return res.json()
    }

    async delete(file_path: string): Promise<void> {
        if (!this.handles(file_path)) {
            return this.next.delete(file_path)
        }
        const parts = split_usr_path(file_path)
        if (!parts) {
            return
        }
        const url = `${API_BASE}save-delete?game=${encodeURIComponent(parts.game)}&slot=${encodeURIComponent(parts.slot)}`
        try {
            await this.api_json(url, {method: 'POST'})
        }
        catch {
            // Deleting a missing file is not an error worth interrupting the player for.
        }
    }

    async exists(file_path: string): Promise<boolean | null> {
        if (!this.handles(file_path)) {
            return this.next.exists(file_path)
        }
        const parts = split_usr_path(file_path)
        if (!parts) {
            return false
        }
        try {
            const slots = await this.list_slots(parts.game)
            return slots.some(s => s.slot === parts.slot)
        }
        catch {
            return false
        }
    }

    private async list_slots(game: string): Promise<ListedSlot[]> {
        if (!game) {
            return []
        }
        const res = await this.api_json(`${API_BASE}save-list?game=${encodeURIComponent(game)}`)
        return (res && res.ok && Array.isArray(res.slots)) ? res.slots as ListedSlot[] : []
    }

    async metadata(): Promise<FilesMetadata> {
        const meta: FilesMetadata = {}
        const game = this.current_game()
        if (game) {
            try {
                for (const {slot, mtime} of await this.list_slots(game)) {
                    meta[`/usr/${game}/${slot}`] = {atime: mtime, mtime} as FileData
                }
            }
            catch {
                // A listing failure just yields an empty folder in the picker.
            }
        }
        // The picker needs a marker for the working folder itself, matching WebStorageProvider.
        meta[this.dirs.working + '/.dir'] = {atime: 0, mtime: 0}
        return meta
    }

    async read(file_path: string): Promise<Uint8Array<ArrayBuffer> | null> {
        if (!this.handles(file_path)) {
            return this.next.read(file_path)
        }
        const parts = split_usr_path(file_path)
        if (!parts) {
            return null
        }
        const url = `${API_BASE}save-read?game=${encodeURIComponent(parts.game)}&slot=${encodeURIComponent(parts.slot)}`
        try {
            const res = await this.api_json(url)
            if (res && res.ok && typeof res.b64 === 'string') {
                return await parse_base64(res.b64)
            }
        }
        catch {
            // Fall through to null (file not found / server unreachable).
        }
        return null
    }

    async rename(dir: boolean, old_path: string, new_path: string): Promise<void> {
        // The byte store has no native rename; emulate it as copy + delete. Directory rename walks the
        // current listing (saves are flat, so this is one game folder's files).
        if (dir) {
            const game = this.current_game()
            for (const {slot} of await this.list_slots(game)) {
                const from = `/usr/${game}/${slot}`
                if (from.startsWith(old_path)) {
                    await this.rename_file(from, from.replace(old_path, new_path))
                }
            }
        }
        else {
            await this.rename_file(old_path, new_path)
        }
    }

    private async rename_file(old_path: string, new_path: string): Promise<void> {
        const data = await this.read(old_path)
        if (data) {
            await this.write({[new_path]: data})
            await this.delete(old_path)
        }
    }

    async write(files: Record<string, Int8Array | Uint8Array>): Promise<void> {
        const next_files: Record<string, Int8Array | Uint8Array> = {}
        for (let [file_path, data] of Object.entries(files)) {
            if (!this.handles(file_path)) {
                next_files[file_path] = data
                continue
            }
            const parts = split_usr_path(file_path)
            if (!parts) {
                continue
            }
            // Emglken sometimes hands us Int8Arrays; normalise to a Uint8Array view over the same bytes.
            const bytes = new Uint8Array(data.buffer, data.byteOffset, data.length)
            const url = `${API_BASE}save-write?game=${encodeURIComponent(parts.game)}&slot=${encodeURIComponent(parts.slot)}`
            try {
                const res = await this.api_json(url, {
                    method: 'POST',
                    headers: {'Content-Type': 'application/octet-stream'},
                    body: bytes as BodyInit,
                })
                if (!res || !res.ok) {
                    throw new Error(res && res.error ? res.error : 'unknown error')
                }
            }
            catch (err: any) {
                await show_alert_dialog('Could not save', `The file ${parts.slot} could not be written to disk: ${err?.message || err}`)
            }
        }
        if (Object.keys(next_files).length) {
            await this.next.write(next_files)
        }
    }
}

/**
 * A browser Dialog identical to asyncglk's ProviderBasedBrowserDialog except that the persistent
 * localStorage provider is replaced by OqApiProvider (real files on disk via /app-api/). The download
 * provider and the /tmp session store are kept unchanged.
 */
export class OpenQuakeDialog implements BrowserDialog {
    'async' = true as const
    private controller?: DialogController
    private dirs: DialogDirectories = {
        storyfile: '',
        system_cwd: '/',
        temp: '/tmp',
        working: '/usr',
    }
    private downloader: DownloadProvider | undefined
    /** One-shot: the slot the next prompt() should return silently (set via window.oqSaves.begin). */
    private oq_autoslot: string | null = null
    /** Auto-clear timer for the one-shot, so a begin() that is never consumed (e.g. the save didn't
     *  fire) can't hijack a later manual save. */
    private oq_autoslot_timer: ReturnType<typeof setTimeout> | null = null
    private providers: (Provider | BrowseableProvider)[] = []

    private clear_autoslot() {
        this.oq_autoslot = null
        if (this.oq_autoslot_timer !== null) {
            clearTimeout(this.oq_autoslot_timer)
            this.oq_autoslot_timer = null
        }
    }

    constructor() {
        // Expose the autosave/resume bridge for the if-player page (app.js). Bound to this live Dialog
        // so app.js reads exactly the game string the provider uses -- no independent derivation.
        const self = this
        const bridge: OqSaves = {
            begin(slot: string) {
                self.oq_autoslot = slot
                // Self-clear if the expected save/restore never consumes it (guards manual saves).
                if (self.oq_autoslot_timer !== null) {
                    clearTimeout(self.oq_autoslot_timer)
                }
                self.oq_autoslot_timer = setTimeout(() => {
                    self.oq_autoslot = null
                    self.oq_autoslot_timer = null
                }, 4000)
            },
            get game() {
                const m = /^\/usr\/([^/]+)/.exec(self.dirs.working)
                return m ? m[1] : ''
            },
            autoSlot: AUTOSLOT,
        }
        if (typeof window !== 'undefined') {
            (window as any).oqSaves = bridge
        }
    }

    async init(options: DialogOptions & DownloadOptions): Promise<void> {
        this.downloader = new DownloadProvider(options)
        const api_provider = new OqApiProvider(this.dirs)
        this.providers = [
            this.downloader,
            new WebStorageProvider('/tmp', sessionStorage, this.dirs),
            api_provider,
        ]

        for (const [i, provider] of this.providers.entries()) {
            const next = this.providers[i + 1]
            if (next) {
                provider.next = next
            }
            if (provider.browseable) {
                this.controller = new DialogController(provider as BrowseableProvider)
            }
        }
    }

    async download(url: string, progress_callback?: ProgressCallback): Promise<string> {
        const file_path = await this.downloader!.download(url, progress_callback)
        this.setup(file_path)
        return file_path
    }

    get_dirs(): DialogDirectories {
        return this.dirs
    }

    async prompt(extension: string, save: boolean): Promise<string | null> {
        // Silent (pseudo-)autosave / resume: return a fixed slot without showing the picker. One-shot,
        // so a normal manual SAVE/RESTORE right after still gets the real file dialog.
        if (this.oq_autoslot) {
            const slot = this.oq_autoslot
            this.clear_autoslot()
            return this.dirs.working + '/' + slot
        }
        if (this.controller) {
            return this.controller.prompt(extension, save)
        }
        return null
    }

    set_storyfile_dir(dir_path: string): Partial<DialogDirectories> {
        return {storyfile: dir_path}
    }

    async upload(filename: string, data: Uint8Array<ArrayBuffer>, main_file = true): Promise<string> {
        const file_path = await this.downloader!.upload(filename, data)
        if (main_file) {
            this.setup(file_path)
        }
        return file_path
    }

    async delete(file_path: string): Promise<void> {
        await this.providers[0].delete(file_path)
    }

    async exists(file_path: string): Promise<boolean> {
        return !!(await this.providers[0].exists(file_path))
    }

    async read(file_path: string): Promise<Uint8Array<ArrayBuffer> | null> {
        return this.providers[0].read(file_path)
    }

    async write(files: Record<string, Uint8Array>): Promise<void> {
        await this.providers[0].write(files)
    }

    private setup(file_path: string): void {
        const parsed_path = path.parse(file_path)
        this.dirs.storyfile = parsed_path.dir
        this.dirs.working = '/usr/' + parsed_path.name.toLowerCase().trim()
        this.controller?.update_working(this.dirs.working)
    }
}
