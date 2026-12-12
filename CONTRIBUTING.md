# Contributing

Thanks for improving DSH Markdown Editor.

## Before you start

- Search existing issues and pull requests.
- For bugs, include your DSH version, OS, reproduction steps, expected/actual behavior, and the browser console output.
- For security issues, follow [SECURITY.md](SECURITY.md) instead of opening a public issue.
- For larger features, open an issue first so the approach can be discussed.

## Development setup

```bash
pnpm install
pnpm run build
pnpm test
```

The build writes `client.js`, `client.editor.js`, `client.katex.js` and `client.mermaid.js`. Commit rebuilt artifacts with source changes so installations from a clone keep working.

## Coding guidelines

- Keep Markdown as the single source of truth; do not introduce a hidden document model.
- Prefer pure helpers for parsing, selection mapping and table operations.
- Keep CodeMirror block-widget heights measurable: no vertical margins/padding on `.cm-line`; use padding inside widgets.
- Reuse the shared visual classes (`.mde-surface`, `.mde-popover`, `.mde-field`, `.mde-popover-actions`) and DSH theme tokens.
- Add or update tests for behavior changes and include a screenshot for visual changes.
- Keep comments and documentation concise; explain *why*, not intermediate reasoning.

## Pull requests

1. Keep the change focused; avoid unrelated formatting churn.
2. Run `pnpm run build` and `pnpm test`; include the commands and results.
3. Update `CHANGELOG.md` for user-visible changes.
4. Describe the motivation, the behavior change and any known limitations.

By contributing, you agree that your contributions are licensed under the [MIT License](LICENSE).
