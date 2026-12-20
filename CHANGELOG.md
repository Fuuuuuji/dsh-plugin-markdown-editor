# Changelog

All notable changes are documented here. This project follows [Semantic Versioning](https://semver.org/).

## [3.4.0] - 2026-12-21

### Added

- A default document title bar above the editable body, resolved from frontmatter `title` or the file name.
- Markdown H1 is now free for body sections; the title bar is not part of the outline or document source.

## [3.3.3] - 2026-12-13

### Fixed

- The native "文件已更新，当前显示为旧内容 / 重新载入" banner is suppressed for the Markdown renderer; reload/touch status appears in the native header only.
- Metadata-only version changes are now reported back to DSH's preview, so its observed version stays in sync and does not trigger a stale-banner flash.

## [3.3.2] - 2026-12-13

### Changed

- Removed the in-body notice bar. External reloads, metadata touches, organize results and other transient messages now appear in the native header status instead, eliminating the layout shift and flicker caused by appearing/disappearing notices.
- The header status is plain text when the document is clean and becomes a save button when dirty.

## [3.3.1] - 2026-12-13

### Changed

- Native-header order is now 路径整理, word count, save status, then the viewer switch and refresh controls.
- The viewer switch label is shortened to **Markdown**.
- The header bridge is shared across the main bundle and the lazy editor chunk, so header controls stay live after tab remounts.

## [3.3.0] - 2026-12-13

### Changed

- Removed the in-body custom title bar to avoid duplicating DSH's native document header.
- Word count, 路径整理 and save status now render in the native document-header action slot for this renderer.
- The save-status control is clickable to save when the buffer is dirty.
- The visual harness and screenshots use a matching native-header mock.

## [3.2.7] - 2026-12-13

### Changed

- Removed the header **插入文件** button and its hidden picker. Files can still be added by paste or drag-and-drop.
- Updated the documentation and screenshots to the simplified header.

## [3.2.6] - 2026-12-13

### Fixed

- Image insertion now uses the file MIME type or a previewable image extension as a fallback, so SVG and other images insert with the required `!` image prefix even when the Host classifies the bytes as a generic attachment.
- Host image detection now handles SVG with leading markup/comments and recognizes BMP/ICO magic bytes.

## [3.2.5] - 2026-12-13

### Fixed

- Inserted images always place the caret on the next line, so the image is rendered as a preview immediately instead of revealing its Markdown source at the insertion boundary.

## [3.2.4] - 2026-12-13

### Fixed

- Selecting a range that contains images no longer source-reveals those images or jumps the layout. Image source is shown only for a collapsed caret strictly inside the image syntax.
- Newly inserted images render immediately in preview mode instead of showing their Markdown source.

## [3.2.3] - 2026-12-13

### Changed

- Hovered table rows/columns now use the same light gray as the header row.
- Re-recorded the demo with captions positioned next to the mouse interaction.

## [3.2.2] - 2026-12-13

### Changed

- Restored the original light header row color; removed the dark first-column fill. Hovered rows/columns use a slightly deeper light gray than the header row; the current cell stays pale yellow.

## [3.2.1] - 2026-12-13

### Changed

- Redesigned the table color palette: the header row and first column are deep gray with light text; hovered rows/columns are light gray; the current cell is pale yellow.

## [3.2.0] - 2026-12-13

### Changed

- Table hover uses a neutral gray row/column tint, with a brighter brand-tinted current cell and inset outline.
- Saves now send content hashes; the Host rebases a version-only change when content is unchanged and treats identical writes as idempotent.
- Saves for the same file are serialized across duplicate editor tabs; saved versions are shared, and a buffer matching disk content is adopted without a conflict.

## [3.1.0] - 2026-12-13

### Changed

- Expanded the reading rhythm: body text uses a 1.92 line height, while headings use tighter line boxes with vertical padding for a clearer hierarchy.
- Collapsed blank source lines before and after tables, standalone images and file cards; their block padding now reserves the spacing.
- Standalone images are centered with vertical breathing room; table cells get roomier padding and line height.

## [3.0.1] - 2026-12-13

### Changed

- The intro video now also demonstrates native quote-to-conversation and path organization with asset renaming.
- Refreshed the demo GIF/MP4; no plugin behavior changes.

## [3.0.0] - 2026-12-13

### Changed

- Consolidated the editor into one shared surface: live preview, floating formatting, table editing, outline, files and conversation quotes.
- Reworked path organization to clean unused files and directories, then stage and renumber used assets in document order.
- File cards now use a full-row native layout with type tiles.
- Replaced the plugin documentation with a concise overview and a new captioned demo video.
- Renamed the shared image/file link editor to `FileLinkEditor` and removed unused state.

## [2.10.1] - 2026-12-13

### Fixed

- Quote-to-conversation now resolves the native composer actions through a hidden `conversation.input.dock` bridge. It no longer depends only on the client Session-scope lookup that could fail after the pane remount.
- Table cell selections now expose the same 引用到对话 action; it quotes the selected cell text and commits the cell edit normally.

## [2.10.0] - 2026-12-13

### Added

- The floating selection toolbar has a **引用到对话** action. It inserts the selected Markdown text into the owning Session's composer through the native conversation input quote API, then focuses the composer.
- The client bundle now injects the conversation UI so the quote service is available when the document is open.

## [2.9.2] - 2026-12-13

### Fixed

- Asset cleanup now removes every unreferenced entry type, not just top-level images: ZIP/PDF/other files and unused subdirectories are removed, while sibling-note references protect shared files.
- Unused directory removal is confined to the document's sibling assets directory; the assets directory itself is never removed.

## [2.9.1] - 2026-12-13

### Fixed

- Path organization now stages every referenced file under a temporary name before assigning final `<document>_<n>` names. Existing canonical names no longer block appearance-order renumbering.
- Old unreferenced assets are removed before staging, so cleanup and renumbering work in one pass.
- File cards now use the full content row, with a native two-line layout: colored type tile, file name and type line.

## [2.9.0] - 2026-12-13

### Added

- Path organization removes files in the sibling `assets/` directory that no Markdown note in the same directory references, before renumbering the used files by document order.
- Sibling notes are scanned so a shared assets directory never loses another note's files.
- File cards now use a native two-line layout: colored file-type tile, file name, and an extension/type line.

## [2.8.2] - 2026-12-13

### Added

- The shared image/file link editor has a **删除** button. It removes the Markdown image or file link from the document and leaves the asset file on disk.

## [2.8.1] - 2026-12-13

### Fixed

- Path organization no longer fails on binary files with `cannot edit ...: binary file`. The Host route now reads the source bytes, publishes them under `assets/`, then removes the source, instead of using the text-oriented `moveFile` API.
- Added binary image and ZIP source-move coverage, including the extension-preserving asset names.

## [2.8.0] - 2026-12-13

### Added

- Header **插入文件** accepts arbitrary attachments, not just images; new files use ordered `<document>_<n>.<ext>` names.
- Native DSH file cards now show a document icon plus extension; clicking opens through the Host `desktopFiles` native opener with a browser fallback.
- SVG clipboard markup is uploaded and kept as SVG when the clipboard provides the vector source.
- The Host asset route accepts arbitrary attachment data and preserves the original extension.

### Fixed

- Newly pasted SVG source no longer falls back to a rasterized PNG when the clipboard exposes SVG markup.
- Path organization asks once for outside-workspace permission and then retries with that grant.

## [2.7.0] - 2026-12-13

### Added

- Path organization asks for explicit permission before moving a file from outside the workspace, then retries with that one-time grant.
- Header **插入文件** and paste/drop now accept images and arbitrary attachments; new files use ordered `<document>_<n>.<ext>` names and non-previewable types render as native file cards.
- Images and file cards share one link editor with a read-only file name, an editable label and the authored Markdown link.
- Newly pasted, existing and path-organized files all go through the same destination-based editing model.

### Fixed

- The image link editor now edits the authored relative destination instead of the resolved `api/file` URL.

## [2.6.1] - 2026-12-13

### Fixed

- Path organization failures now name the file and the reason (missing, outside workspace/permission, target exists, unsupported type, too large, Host offline) instead of only showing a count.
- Organizer messages now say “文件” rather than “图片”, matching image and attachment support.

## [2.6.0] - 2026-12-13

### Added

- Path organization now covers non-image local attachments such as SVG, ZIP, PDF and DOCX; every local file link is moved to the sibling `assets/` directory and renamed `<document>_<n>` in document order.
- Local non-image links render as native DSH file cards showing the file name and extension; their contents are never loaded into the editor.
- The Host asset route moves arbitrary workspace files with `moveFile`, preserving extensions and avoiding in-memory copies for large archives.

## [2.5.0] - 2026-12-13

### Changed

- The header image action is now **路径整理** instead of inserting new images.
- It scans the current document's local image links in appearance order, moves each file into the sibling `assets/` directory, renames it `<document>_<n>` and rewrites the Markdown links in one transaction.
- Remote/data image links are left untouched; duplicate sources share one moved asset.
- Pasted/dropped images keep the content-addressed upload flow.

## [2.4.0] - 2026-12-13

### Added

- Header **插入图片** button with a native image picker.
- Picked images are saved to the document's sibling `assets/` directory as `<document>_<n>`, preserving selection order and continuing after existing numbered files.
- The Host asset route accepts an exact-name mode for this flow; pasted/dropped images keep content-addressed names.

## [2.3.0] - 2026-12-13

### Added

- Paste or drag images into the editor and save them beside the document under `assets/`, then insert a relative Markdown link.
- Supported formats: PNG, JPEG, GIF, WebP and AVIF, up to 16 MB per image.
- Content-addressed asset names avoid collisions and deduplicate repeated pastes.
- Absolute/iCloud document paths are resolved through the same Host workspace boundary as text saves.

## [2.2.5] - 2026-12-13

### Fixed

- Fixed documents opened through an absolute `dsh-resource://file/session/...//Users/...` address. The parser was dropping the address's leading slash and asking the Host for a workspace-relative `Users/...` path, so an existing iCloud file appeared missing. Absolute addresses now keep their absolute path.
- Added a parser regression test for absolute resource addresses.

## [2.2.4] - 2026-12-13

### Fixed

- Reopened tabs now recover a renamed document from its last-known content fingerprint; a uniquely similarly named sibling is the fallback when no fingerprint is stored.
- A transiently missing path, such as an iCloud materialization or a just-settled rename, is retried before the read-failure screen appears.
- Added regression coverage for reopened-tab rename recovery and initial-selection state.

## [2.2.3] - 2026-12-13

### Fixed

- The floating format toolbar now appears only for a non-empty text selection; typing or placing a bare caret no longer opens it. The table-cell editor follows the same rule.
- External file renames no longer end in a read/save failure. The editor follows a uniquely matching renamed sibling and keeps saving there; if the match is ambiguous or the file was moved, the current buffer is preserved as a draft with retry and save-as-copy actions.
- Updated the demo screenshots and video to show selection-driven formatting.

## [2.2.2] - 2026-12-13

### Added

- `examples/demo.md` template document for trying the editor.
- Demo video (`docs/assets/demo.mp4`) and animated GIF preview in both READMEs.
- Direct demo and example links in the English/Chinese READMEs and plugin introductions.

## [2.2.1] - 2026-12-13

### Documentation

- README restructured to the community plugin template: language switch, badges, contents, direct feature statements, screenshots, installation, shortcuts, architecture and documentation links.
- Added a Chinese README (`README.zh-CN.md`).
- Documentation screenshots now use a dedicated generic template document instead of a sample note.
- Removed process-style commentary from the plugin introduction.

## [2.2.0] - 2026-12-13

### Added

- Open-source project packaging: README, license, contribution and security docs.
- Centered, equal-width screenshot gallery and visual style guide.
- Compact right-side heading outline with hierarchy, current-section highlight and hover preview.
- Drag-to-reorder table rows and columns with source highlighting and a drop-position line.
- Focused source display for headings, inline formats and links, linked to the floating format bar.

### Fixed

- Same-length table reorders now replace the rendered widget DOM immediately.
- Drag events work through document-level pointer/mouse listeners and geometric hit-testing.
- Heading level changes work symmetrically in both directions.
- CommonMark delimiter-flanking edge cases around CJK punctuation.
- Heading line spacing now provides readable hierarchy without breaking the editor height map.

## [2.0.0] - 2026-12-12

- Unified WYSIWYG editor with autosave, conflict handling and encoding preservation.
- Live preview for Markdown, tables, formulas, Mermaid, images, footnotes and frontmatter.
- DSH native visual system, lazy KaTeX/Mermaid chunks and an extensible renderer registry.

## [0.1.0] - 2026-12-11

- Initial local DSH bundle.
