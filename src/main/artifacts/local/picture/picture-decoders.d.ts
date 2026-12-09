/**
 * The parts of the two picture decoders the picture thread calls. Neither
 * package ships types for the entry used here.
 */

declare module 'utif' {
  /** One image of a TIFF: its tags by `t<number>`, and its size once decoded. */
  export interface UtifImage {
    width?: number;
    height?: number;
    [tag: string]: unknown;
  }
  interface Utif {
    decode(bytes: Uint8Array | ArrayBuffer): UtifImage[];
    decodeImage(bytes: Uint8Array | ArrayBuffer, image: UtifImage, images?: UtifImage[]): void;
    toRGBA8(image: UtifImage): Uint8Array;
    encodeImage(rgba: Uint8Array | ArrayBuffer, width: number, height: number, metadata?: Record<string, unknown>): ArrayBuffer;
  }
  const utif: Utif;
  export default utif;
}

declare module 'libheif-js/wasm-bundle' {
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
