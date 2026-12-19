/**
 * The names a design kit's files go by (#1488), in a module of their own so the host script, the
 * save's folder reader and the serializer share them without importing each other.
 *
 * The project's kit is `.kangentic/design-kit/`: `styles.css`, `assets/`, `pages/`, `fragments/`
 * and `kit.json`. A task's drawing folder gets a copy in two parts. `kit/` holds what a board links
 * (the stylesheet and its files), so a saved version keeps it. `kit-markup/` holds the markup a
 * drawing is built from, which a save leaves out.
 */

/** The project's kit, a folder of `.kangentic`. */
export const DESIGN_KIT_FOLDER = 'design-kit';

/**
 * In the project's kit folder: one folder per build of the app (#1495), `builds/<key>/`. A folder of
 * its own, so listing the builds never lists the kit folder's root, which every artifact fs refuses.
 */
export const KIT_BUILDS_FOLDER = 'builds';

/** In the drawing folder: what a board links, saved with each version. */
export const KIT_FOLDER_FROM_BOARD = 'kit';

/** In the drawing folder: the captured markup, which a save never takes in. */
export const KIT_MARKUP_FOLDER = 'kit-markup';

/** Fonts and pictures, beside the stylesheet in both places. */
export const KIT_ASSETS_FOLDER = 'assets';

export const KIT_STYLES_FILE = 'styles.css';
export const KIT_PAGES_FOLDER = 'pages';
export const KIT_FRAGMENTS_FOLDER = 'fragments';
export const KIT_RECORD_FILE = 'kit.json';
