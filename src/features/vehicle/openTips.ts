/** Lets another screen open "Your car" on its tips (on a phone they are a page of their own). */
let wanted = false;

export const requestCarTips = () => {
  wanted = true;
};
/** Read while the car page mounts; cleared once it has. */
export const carTipsRequested = () => wanted;
export const clearCarTipsRequest = () => {
  wanted = false;
};
