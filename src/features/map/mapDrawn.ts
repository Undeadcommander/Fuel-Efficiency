/** Settles once the map has drawn its first tiles (or stopped waiting for them): code for later screens starts after that. */
let done!: () => void;
export const mapDrawn = new Promise<void>((resolve) => {
  done = resolve;
});
export const markMapDrawn = (): void => done();
