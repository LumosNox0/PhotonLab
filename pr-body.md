## Summary

Three fixes to the settings menu added in PR #45:

1. **Settings cog moved into sidebar** — The settings gear was repositioned from a floating workspace overlay into the left sidebar below the stats panel, with menu CSS scoped to the sidebar (no absolute positioning, no z-index).

2. **Unresponsive menu fix** — The click-outside handler had inverted logic (returned early while the menu was open, so clicks never closed it). Rewritten to close on any click outside the settings menu or button.

3. **Theme & UI style dropdowns** — Theme and UI style options converted from clickable option divs to native select dropdowns, with change handlers rebound via off/on to prevent stacking.

4. **Settings change handler bug fix** — All change handlers used e.target.val() on raw DOM elements, which returns undefined (jQuery's .val() is a method on jQuery objects, not native elements). Changed to e.target.value so theme, UI style, and default quality changes actually apply when selected.

## Files changed
- app-patches/index.html — settings gear moved into leftColumn, dropdown markup, scoped CSS
- app-patches/src/zen-ui.coffee — click-outside handler fix, dropdown binding, .value fix in all change handlers

## Tests
All 9 test suites pass: test-quality, test-serialize, test-fixes, test-brightness, test-optics, test-init, test-audit-fixes, test-fillin-e2e, test-fillin-renderer.
