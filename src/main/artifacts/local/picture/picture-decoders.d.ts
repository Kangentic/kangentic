/**
 * The parts of libheif-js the picture thread calls. The package ships no types
 * for the entry used here.
 */

declare module 'libheif-js/wasm-bundle.js' {
  export interface HeifImage {
    get_width(): number;
    get_height(): number;
    /** Draws the image into `target.data` as RGBA, then calls back with `target`, or with null when it could not. */
    display(target: { data: Uint8ClampedArray; width: number; height: number }, callback: (shown: unknown) => void): void;
    free(): void;
  }
  interface Libheif {
    HeifDecoder: new () => { decode(bytes: Uint8Array | ArrayBuffer): HeifImage[] };
  }
  const libheif: Libheif;
  export default libheif;
}
