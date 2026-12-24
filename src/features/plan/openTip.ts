/** Lets the car page open the drive plan with one tip picked. */
let wanted: string | undefined;

export const requestTip = (id: string) => {
  wanted = id;
};
/** Read while the plan mounts; cleared once it has. */
export const requestedTip = () => wanted;
export const clearRequestedTip = () => {
  wanted = undefined;
};
