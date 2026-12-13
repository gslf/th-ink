# th.ink

![th.ink in English](src/screenshots/desktop-en.png)

A quiet place to think. Markdown, voice, and very little else.

## Make room for your thoughts

- Write in Markdown. Keep the syntax visible, see the formatting as you type.
- Lists read like lists: gently indented, with wrapped lines aligned under their own text.
- Choose a font and text size for your notes. Code stays monospace, with offline syntax highlighting.
- Switch between writing and offline dictation, in English or Italian.
- Go into focus mode. Just the page and the controls you need.
- Organize notes with folders, favorites, tags, and emoji — for notes and folders alike.
- Right-click for actions. Drag to move, undo a move, or restore from the trash. Empty the trash to delete for good.
- Set reminders, including recurring ones.
- Turn a folder into a static journal. Export one ZIP, with search, RSS, and SEO metadata.
- Search offline. Keep revisions. Import and export Markdown.

Light, dark, or system theme. Phone, tablet, or desktop.

## New in 0.2.2

- **Empty the trash.** One button in the trash view, or from the command palette. It asks first, then removes notes, folders, and their history for good.
- **Gone from the cloud too.** With Filen sync, emptied notes are erased from your cloud folder and from your other devices. A note edited elsewhere in the meantime comes back instead of being lost.
- **Better lists.** List items sit a little further in, and a long item wraps under its text, not under the dash. Works for nested, numbered, and task lists.

## Your notes, your space

Notes live in your browser. No account is needed for writing.
Optional Filen sync encrypts your archive before uploading it.
Emptying the trash erases those notes from the cloud. A single small register
of deletions, holding identifiers and dates only, tells your other devices to
drop their copies; its entries expire after twelve months. A file that merely
goes missing is never treated as a deletion. Update the app on every device
before emptying the trash: older versions stop syncing until they are updated.
Speech recognition and synthesis run on your device.

Remote reminders use a separate, single-owner PHP backend. It stores reminder
text, schedules, note titles and identifiers, and device subscriptions—not full
note bodies. A push service accepting a notification does not guarantee that
your device will display it.

Journal exports contain only the selected folder and its subfolders. Nothing
is uploaded automatically. Choose a site title; an optional `index` note in the
selected folder introduces the homepage. Subfolders appear in the sidebar.
Keep backups of notes you want to keep.

## Under the surface

Plain HTML, CSS, and JavaScript. CodeMirror for editing. C/WebAssembly for search.
`src/` contains the source. The build generates `dist/`, ready to upload.
Generated files stay out of Git.
Private configuration, credentials, databases, backups, and downloaded dependencies
are excluded from Git.

## License

Original code: [MIT](LICENSE). Third-party components keep their own licenses,
including GPL-3.0 and AGPL-3.0. See [THIRD_PARTY.md](THIRD_PARTY.md).
